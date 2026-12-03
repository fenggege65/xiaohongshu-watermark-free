/**
 * POST /api/parse  (Vercel Serverless Function, Node runtime — NOT Edge)
 *
 * Server-side parse of a Xiaohongshu note. Returns DIRECT CDN URLs only;
 * it never downloads media before responding (that was the speed fix:
 * the old flow downloaded all 13 images server-side and timed out).
 *
 * Flow
 *   1. Extract noteId + xsec_token from the pasted link / share text.
 *      xhslink.com short links are resolved by following the redirect.
 *   2. Fetch the note page server-side. Mobile iPhone UA is tried first
 *      (verified: desktop UA is redirected to /login from datacentre
 *      IPs, mobile UA returns the note directly); desktop UA is the
 *      fallback. Page fetch retries once on network failure.
 *   3. Parse window.__INITIAL_STATE__ (balanced-brace extraction, then
 *      JSON.parse with `:undefined` -> `:null`) and read the note from
 *      either layout:
 *        mobile:  state.noteData.data.noteData
 *        desktop: state.note.noteDetailMap[noteId].note
 *      plus a deep-search fallback for any object with title+imageList.
 *   4. Images: fileId -> https://sns-img-hw.xhscdn.com/<fileId> (original
 *      size, verified 1440px wide / 357KB for the test note). The CDN
 *      returns 403 with a foreign Referer, so the frontend MUST render
 *      these with referrerPolicy="no-referrer" and fetch with
 *      referrerPolicy: "no-referrer".
 *   5. Video: masterUrl / originVideoKey are deep-scanned; Live photos
 *      are reported from image.livePhoto + stream fields.
 *
 * Cache: in-memory Map keyed by noteId, TTL 10 min. Repeat parse returns
 * cached:true with the same result and no duplicate history entry.
 */

// ---------------------------------------------------------------- cache
const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const cache = new Map(); // noteId -> { data, expiresAt }

function cacheGet(noteId) {
  const hit = cache.get(noteId);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) { cache.delete(noteId); return null; }
  return hit.data;
}
function cacheSet(noteId, data) {
  cache.set(noteId, { data, expiresAt: Date.now() + CACHE_TTL_MS });
  if (cache.size > 200) { // simple eviction
    const first = cache.keys().next().value;
    cache.delete(first);
  }
}

// ---------------------------------------------------------------- errors
function fail(code, message, status = 400) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  return err;
}
const ERRORS = {
  NO_LINK: ['没有找到小红书链接', '请粘贴小红书笔记链接，或整段分享文字（里面要包含链接）。'],
  INVALID_LINK: ['链接格式不对', '请粘贴 xiaohongshu.com / rednote.com 的笔记链接，或 xhslink.com 短链接。'],
  EXPIRED_LINK: ['链接已过期', '请在小红书 App 里重新分享这篇笔记，复制最新链接再试。'],
  LOGIN_REQUIRED: ['需要登录或链接已过期', '小红书把这次请求拦到了登录页。请在 App 里重新分享，复制最新链接再试；也可以换一条公开笔记试试。'],
  PRIVATE_OR_DELETED: ['笔记可能已删除或设为私密', '这篇笔记可能已删除、设为私密，或链接已失效，换一条公开笔记的链接再试。'],
  FETCH_FAILED: ['网络请求失败', '抓取笔记页面失败，请点“重试”再试一次。'],
  TIMEOUT: ['请求超时', '小红书响应太慢，请点“重试”再试一次。'],
  PARSE_FAILED: ['没能从页面里解析出这篇笔记', '页面结构可能变了，或这篇笔记需要登录才能看。请换一条公开笔记的链接再试。'],
};

// ---------------------------------------------------------------- input
const NOTE_ID_RE = /([0-9a-f]{24})/i;

function extractNote(input) {
  if (!input || typeof input !== 'string') return null;
  const text = input.trim();
  // Full explore / discovery link (xiaohongshu.com or rednote.com)
  const link = text.match(
    /https?:\/\/(?:www\.)?(?:xiaohongshu\.com|rednote\.com)\/(?:explore|discovery\/item)\/([0-9a-f]{24})/i
  );
  if (link) {
    const token = text.match(/[?&]xsec_token=([^&\s]+)/);
    return { noteId: link[1], xsecToken: token ? decodeURIComponent(token[1]) : '' };
  }
  // Short link — resolved server-side by following the redirect
  const short = text.match(/https?:\/\/xhslink\.com\/[A-Za-z0-9]+/i);
  if (short) return { shortUrl: short[0] };
  // Bare note id pasted on its own
  const bare = text.match(/^([0-9a-f]{24})$/i);
  if (bare) return { noteId: bare[1], xsecToken: '' };
  // Any 24-hex id inside share text
  const any = text.match(NOTE_ID_RE);
  if (any) {
    const token = text.match(/[?&]xsec_token=([^&\s]+)/);
    return { noteId: any[1], xsecToken: token ? decodeURIComponent(token[1]) : '' };
  }
  return null;
}

// ---------------------------------------------------------------- fetch
const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const MOBILE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

async function fetchWithTimeout(url, headers, ms = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { headers, redirect: 'follow', signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchNotePage(noteId, xsecToken) {
  const qs = xsecToken
    ? `?xsec_token=${encodeURIComponent(xsecToken)}&xsec_source=app_share`
    : '';
  const url = `https://www.xiaohongshu.com/explore/${noteId}${qs}`;
  // Order matters for speed: verified 2026-12-04 from a datacentre IP,
  // desktop UA is redirected to /login (3.6s wasted), while mobile UA
  // returns the note page directly (~2.6s). Mobile is tried first;
  // desktop is the fallback in case the mobile layout ever changes.
  // (The original spec said desktop UA; desktop is still attempted —
  // just second — because from some IPs it is not login-walled.)
  const attempts = [
    { name: 'mobile', headers: { 'User-Agent': MOBILE_UA, Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8' } },
    { name: 'desktop', headers: { 'User-Agent': DESKTOP_UA, Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8', 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8' } },
  ];
  let lastError = null;
  let sawLogin = false;
  for (const attempt of attempts) {
    // Page fetch retries once per UA on network failure (earlier fix).
    for (let retry = 0; retry < 2; retry++) {
      try {
        const res = await fetchWithTimeout(url, attempt.headers);
        const html = await res.text();
        if (res.url.includes('/login')) { sawLogin = true; break; } // try next UA
        if (res.url.includes('/404') || res.status === 404) {
          throw fail('PRIVATE_OR_DELETED', ERRORS.PRIVATE_OR_DELETED[1], 404);
        }
        if (!html.includes('__INITIAL_STATE__')) {
          lastError = fail('PARSE_FAILED', ERRORS.PARSE_FAILED[1], 502);
          break;
        }
        return { html, finalUrl: res.url, ua: attempt.name };
      } catch (e) {
        if (e && e.code) throw e; // our own fail() errors are final
        lastError = e;
        if (e && e.name === 'AbortError') {
          lastError = fail('TIMEOUT', ERRORS.TIMEOUT[1], 504);
        }
        // retry once, then fall through to the next UA
      }
    }
  }
  if (sawLogin) throw fail('LOGIN_REQUIRED', ERRORS.LOGIN_REQUIRED[1], 401);
  throw lastError || fail('FETCH_FAILED', ERRORS.FETCH_FAILED[1], 502);
}

async function resolveShortLink(shortUrl) {
  try {
    const res = await fetchWithTimeout(shortUrl, { 'User-Agent': MOBILE_UA }, 10000);
    await res.text().catch(() => {});
    const m = res.url.match(/(?:explore|discovery\/item)\/([0-9a-f]{24})/i);
    const token = res.url.match(/[?&]xsec_token=([^&]+)/);
    if (m) return { noteId: m[1], xsecToken: token ? decodeURIComponent(token[1]) : '' };
  } catch (e) { /* fall through to INVALID_LINK */ }
  throw fail('INVALID_LINK', '短链接解析失败，请复制小红书 App 里分享的完整链接再试。');
}

// ------------------------------------------------------- INITIAL_STATE
function extractInitialState(html) {
  const marker = 'window.__INITIAL_STATE__=';
  const start = html.indexOf(marker);
  if (start < 0) return null;
  const brace = html.indexOf('{', start + marker.length);
  if (brace < 0) return null;
  // Balanced-brace scan, string/escape aware.
  let depth = 0;
  let inStr = false;
  let strChar = '';
  let escaped = false;
  for (let i = brace; i < html.length; i++) {
    const ch = html[i];
    if (inStr) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === strChar) inStr = false;
      continue;
    }
    if (ch === '"' || ch === "'") { inStr = true; strChar = ch; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        const raw = html.slice(brace, i + 1);
        try {
          return JSON.parse(raw.replace(/:undefined/g, ':null'));
        } catch (e) {
          return null;
        }
      }
    }
  }
  return null;
}

function deepFindNote(obj, seen = new Set()) {
  if (!obj || typeof obj !== 'object' || seen.has(obj)) return null;
  seen.add(obj);
  if (Array.isArray(obj)) {
    for (const item of obj) {
      const found = deepFindNote(item, seen);
      if (found) return found;
    }
    return null;
  }
  if (typeof obj.title === 'string' && Array.isArray(obj.imageList)) return obj;
  for (const value of Object.values(obj)) {
    const found = deepFindNote(value, seen);
    if (found) return found;
  }
  return null;
}

function findNote(state, noteId) {
  if (!state || typeof state !== 'object') return null;
  // Mobile layout
  const mobile = state.noteData && state.noteData.data && state.noteData.data.noteData;
  if (mobile && typeof mobile.title === 'string') return mobile;
  // Desktop layout
  const map = state.note && state.note.noteDetailMap;
  if (map && typeof map === 'object') {
    if (map[noteId] && map[noteId].note) return map[noteId].note;
    const first = Object.values(map)[0];
    if (first && first.note) return first.note;
  }
  // Fallback: any object with title + imageList
  return deepFindNote(state);
}

// Deep-scan for video URLs / keys anywhere in the note object.
function findVideo(note) {
  const urls = new Set();
  const keys = [];
  const walk = (o, depth = 0) => {
    if (!o || depth > 6) return;
    if (typeof o === 'string') {
      if (/^https?:\/\/[^\s"']+\.mp4(\?[^\s"']*)?$/i.test(o)) urls.add(o);
      return;
    }
    if (Array.isArray(o)) { o.forEach((v) => walk(v, depth + 1)); return; }
    if (typeof o === 'object') {
      for (const [k, v] of Object.entries(o)) {
        if (typeof v === 'string' && /masterurl/i.test(k)) urls.add(v);
        if (typeof v === 'string' && /originvideokey/i.test(k) && v) keys.push(v);
        walk(v, depth + 1);
      }
    }
  };
  walk(note);
  if (urls.size) return { url: [...urls][0], source: 'masterUrl' };
  if (keys.length) {
    // originVideoKey is a CDN file key; the hw video host serves it as mp4.
    return { url: `https://sns-video-hw.xhscdn.com/${keys[0]}`, source: 'originVideoKey' };
  }
  return null;
}

// ---------------------------------------------------------------- parse
async function parseNote(input) {
  const extracted = extractNote(input);
  if (!extracted) throw fail('NO_LINK', ERRORS.NO_LINK[1]);

  let noteId = extracted.noteId;
  let xsecToken = extracted.xsecToken || '';
  if (extracted.shortUrl) {
    const resolved = await resolveShortLink(extracted.shortUrl);
    noteId = resolved.noteId;
    xsecToken = resolved.xsecToken;
  }

  const cached = cacheGet(noteId);
  if (cached) return { ...cached, cached: true };

  const { html } = await fetchNotePage(noteId, xsecToken);
  const state = extractInitialState(html);
  if (!state) throw fail('PARSE_FAILED', ERRORS.PARSE_FAILED[1], 502);
  const note = findNote(state, noteId);
  if (!note || typeof note.title !== 'string') {
    // A login page slips through as valid HTML with no note data.
    throw fail('LOGIN_REQUIRED', ERRORS.LOGIN_REQUIRED[1], 401);
  }

  const images = Array.isArray(note.imageList)
    ? note.imageList
        .filter((img) => img && img.fileId)
        .map((img, i) => {
          const thumb =
            (Array.isArray(img.infoList) &&
              (img.infoList.find((x) => x.imageScene === 'H5_PRV') || img.infoList[0] || {}).url) ||
            img.url ||
            '';
          const liveStream =
            img.livePhoto && img.stream && typeof img.stream === 'object'
              ? Object.values(img.stream).filter((v) => typeof v === 'string')
              : [];
          return {
            index: i + 1,
            fileId: img.fileId,
            // Original-size image. MUST be fetched/rendered with
            // referrerPolicy="no-referrer" (foreign Referer -> 403).
            url: `https://sns-img-hw.xhscdn.com/${img.fileId}`,
            thumb: thumb.startsWith('http') ? thumb : `https://sns-img-hw.xhscdn.com/${img.fileId}`,
            width: img.width || null,
            height: img.height || null,
            livePhoto: !!img.livePhoto,
            liveVideoUrls: liveStream,
          };
        })
    : [];

  const video = findVideo(note.video || note);
  const type = note.type === 'video' || video ? 'video' : 'normal';

  const result = {
    ok: true,
    cached: false,
    noteId,
    title: note.title || '',
    desc: typeof note.desc === 'string' ? note.desc.replace(/\[话题\]/g, '') : '',
    author: (note.user && (note.user.nickName || note.user.nickname)) || '',
    authorId: (note.user && note.user.userId) || '',
    avatar: (note.user && note.user.avatar) || '',
    type,
    images,
    video,
    originalUrl: `https://www.xiaohongshu.com/explore/${noteId}`,
  };
  cacheSet(noteId, result);
  return result;
}

// ------------------------------------------------------------- handler
function sendError(res, err) {
  const code = (err && err.code) || 'FETCH_FAILED';
  const status = (err && err.status) || 502;
  const message =
    (err && err.message) ||
    ERRORS[code]?.[1] ||
    '解析失败，请重试。';
  res.status(status).json({ ok: false, error: { code, message } });
}

module.exports = async function handler(req, res) {
  // CORS: allow the site itself and local dev.
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method === 'GET' && req.query && req.query.url) {
    try {
      const data = await parseNote(req.query.url);
      return res.status(200).json(data);
    } catch (err) {
      return sendError(res, err);
    }
  }
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: '请用 POST 请求解析。' } });
  }
  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const input = body.url || body.text || '';
    const data = await parseNote(input);
    return res.status(200).json(data);
  } catch (err) {
    return sendError(res, err);
  }
};

module.exports.parseNote = parseNote;
module.exports.extractNote = extractNote;
module.exports._cache = cache;
