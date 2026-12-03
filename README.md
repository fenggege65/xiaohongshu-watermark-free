# 小红书去水印下载器 — Vercel 独立部署版

粘贴小红书笔记链接，服务端解析出无水印原图 / 视频 / 实况照片直链，
前端并行预览、逐张下载、一键打包 ZIP。解析记录只存在本机浏览器。

> 这是独立部署版，与 Muse 里的全栈版（slug `xiao-hong-shu-qu-shui-yin-fu-wu-qi-ban`）
> 功能相同、代码分开，可直接部署到 Vercel 免费版。

## 目录结构

```
vercel-xiaohongshu/
├── index.html        # 静态前端：粉色主题、单条/批量解析、预览、ZIP、历史、教程、FAQ
├── api/
│   └── parse.js      # Vercel Serverless Function（Node 运行时，非 Edge）
│                     # 抓笔记页 → 解析 __INITIAL_STATE__ → 返回原图直链
├── vercel.json       # parse 函数 maxDuration 60s
├── package.json      # 无运行时依赖；JSZip 用 CDN（前端打包用）
├── test-parse.js     # 本地测试：node test-parse.js
└── README.md
```

## 关键设计（都是之前踩过坑的）

- **只返回直链，不先下载**：服务器只读笔记页就返回
  `https://sns-img-hw.xhscdn.com/<fileId>` 原图直链，浏览器并行加载预览，
  点下载时才取图。以前“服务器先把图全下完再返回”会超时报网络错误。
- **图片必须 no-referrer**：xhscdn 对带外站 Referer 的请求返回 403，
  实测无 Referer 返回 200、有外站 Referer 返回 403。
  前端 `<img referrerPolicy="no-referrer">`，下载/ZIP 时
  `fetch(url, { referrerPolicy: 'no-referrer' })`。
- **桌面 UA 会被拦到登录页**：2026-12-04 从数据中心 IP 实测，
  桌面 UA 请求 `xiaohongshu.com/explore/<id>` 会 302 跳到
  `rednote.com/login`，移动端 iPhone UA 直接返回笔记页。
  所以代码先试移动端 UA，桌面 UA 作备用；两种页面结构都支持：
  移动端 `state.noteData.data.noteData`，桌面端
  `state.note.noteDetailMap[noteId].note`，另有深搜兜底。
- **缓存**：内存 Map 按 noteId 缓存 10 分钟，重复解析返回
  `cached: true`，不重复建历史。
- **ZIP 不压缩**：图片已是 JPEG 压缩格式，JSZip 用 `compression: 'STORE'`
  只存储不压缩，客户端打包，速度更快。
- **历史在 localStorage**：Vercel 免费版没有数据库，解析记录存在本机浏览器。
- **批量**：前端一次最多 5 条，并发调用 `/api/parse`。

## 本地测试

```bash
node test-parse.js
# 默认测这条已验证的链接：
# https://www.xiaohongshu.com/explore/6a06560f000000003601d76a?xsec_token=...
```

2026-12-04 实测结果（本机直连）：

| 测试 | 结果 |
|---|---|
| 首次解析 | ok，约 2.6 秒（移动端 UA 一次成功），标题 `二次函数`，作者 `筱瑜琳萧`，13 张图，1440 宽原图，无视频 |
| 重复解析 | `cached: true`，0 毫秒，13 张图 |
| 无链接输入 | 正常报错 `NO_LINK`，中文提示 |
| 桌面 UA（旧顺序） | 首次解析约 6.0 秒（桌面先被拦到登录页 3.6 秒，再走移动端），结果一样 |

> 注意：`xsec_token` 有时效。如果以后这条链接报“链接已过期”，
> 请在小红书 App 里重新分享，复制最新链接再测——不是代码问题。

## 部署到 Vercel（免费版）

### 方法 A：网页上传（不用装任何东西）

1. 打开 <https://vercel.com>，用 GitHub 账号登录（没有就注册一个）。
2. 点 **Add New → Project → Import**，选 **Upload** / 拖入本项目文件夹
   （或先把本文件夹推到 GitHub 再 Import 仓库）。
3. Framework Preset 选 **Other**（纯静态 + Serverless Function，不用构建），
   其他默认，直接点 **Deploy**。
4. 部署成功后得到免费域名，如 `https://xiaohongshu-xxx.vercel.app`，
   打开就能用。以后改代码重新部署即可。

### 方法 B：命令行

```bash
npm i -g vercel
cd vercel-xiaohongshu
vercel login        # 按提示在浏览器登录
vercel deploy       # 预览部署
vercel --prod       # 正式部署
```

### 部署后必测

1. 打开你的 `*.vercel.app` 域名，粘贴这条链接解析：
   `https://www.xiaohongshu.com/explore/6a06560f000000003601d76a?xsec_token=CBQA0ajQsAbpN6YKdGJm0wTKlEI48_ouvgHEdqjJ-Xu74=&xsec_source=app_share`
   （token 若过期，先在 App 里重新分享拿新链接）
2. 应返回 13 张图，标题“二次函数”；第二遍应显示“缓存命中 · 秒出”。
3. 点一张图下载、再点“一键打包 ZIP”确认能下载。

## 免费版限制（实测前要知道的）

- Vercel Hobby 免费版：个人非商用，100GB 流量/月、100 万次函数调用/月，
  单次函数最长 300 秒（本项目 `vercel.json` 只申请 60 秒，够用）。
- Vercel 的 IP 也是数据中心 IP，桌面 UA 同样可能被拦到登录页——
  代码已先走移动端 UA；如果部署后仍报“需要登录”，说明小红书
  拦了 Vercel 的出口 IP，可尝试换部署地区（Vercel 项目设置里改
  Function Region，如改到新加坡/东京）或换 Render 等平台。
- 视频解析未用带有效 `xsec_token` 的真实视频链接端到端验证过；
  代码走 `masterUrl` / `originVideoKey` 深搜兜底，失败时返回
  直链下载、不整单报错。
- 缓存是进程内内存：Vercel Serverless 实例冷启动/多实例时缓存
  可能不命中，这是免费版的正常现象，不影响正确性。
