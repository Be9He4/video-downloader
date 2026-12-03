# All Down

一个把**网页浏览器**和**视频下载器**合在一起的 Electron 桌面应用。在内置浏览器里打开任意网页,页面会自动出现一个悬浮下载按钮,点一下即可解析当前页面的视频流并下载 —— 支持 Bilibili 直连解析、yt-dlp 兜底、以及通用网络嗅探。

![platform](https://img.shields.io/badge/platform-Windows-x64) ![electron](https://img.shields.io/badge/Electron-42-47848F) ![react](https://img.shields.io/badge/React-19-61DAFB) ![license](https://img.shields.io/badge/license-MIT-blue)

## 功能特性

- **内置浏览器**:基于 Electron `<webview>`,可浏览任意网站,悬浮下载按钮自动注入到每个页面。
- **多源解析**(按优先级回退):
  1. DOM 抓取的播放列表(多集)→ 进入分集选择
  2. **Bilibili 直连**:解析 `window.__playinfo__` 的 DASH manifest,绕过 yt-dlp 直接用 ffmpeg 合并音视频
  3. **yt-dlp 兜底**:导出会话 cookie 后调用 yt-dlp,覆盖上千个站点
  4. **通用嗅探**:通过网络监听 `.m3u8 / .mp4 / .flv` 和 `<video>` src 兜底
- **Bilibili 特化**:多-P / 番剧 / UGC 合集自动识别为播放列表;在内置浏览器登录后自动用登录态解锁 1080p;DASH 视频轨 + 最高质量音频轨自动合并。
- **下载引擎**:`bilibili-` / `generic-video-` 前缀的格式走 ffmpeg `-c copy`(无转码,快),其余走 yt-dlp 合并 mp4。
- **下载管理器**:最多 8 个并发、FIFO 队列、实时进度/速度/ETA、**取消**、**失败重试**、文件名自动去重。
- **设置**:自定义下载目录、自动下载最高画质(跳过格式选择对话框)。
- **跨页面 cookie 透传**:内置浏览器里的登录态会自动导出为 Netscape 格式交给 yt-dlp,无需手动复制 cookie。

## 从源码运行

建议使用 Node.js 24 LTS 和 Windows x64。首次安装需要联网获取 Electron、yt-dlp 和 ffmpeg；Linux 可运行离线回归测试。

```bash
npm ci
npm run dev        # 启动 Vite dev server + Electron,Renderer HMR
```

## 打包成 exe

```bash
npm run package    # build -> bytenode 编译 main.js -> electron-builder 输出 release/
```

产物在 `release/All Down 0.0.0.exe`(Windows x64 portable,双击即用,无需安装)。

> 打包流程的三步:① `vite build` 生成 `dist/`(渲染器)+ `dist-electron/`(main/preload/inject);② `bytenode` 把 `main.js` 编译成 V8 字节码 `main.jsc` 作为核心引擎保护( preload/inject 保持明文,因为它们运行在沙箱里无法 `require('bytenode')`);③ `electron-builder` 打包,`ffmpeg-static` 和 `yt-dlp` 二进制自动解包到 `app.asar.unpacked/`。

## 使用方法

1. 启动应用,在内置浏览器地址栏输入或搜索,打开视频页面(如一个 Bilibili 视频)。
2. 页面右下角出现悬浮下载按钮 —— 点它。
3. 弹出"Download Quality"对话框,列出可用画质(分辨率 / 编码 / 帧率)。Bilibili 视频如果未登录会提示"请在内置浏览器登录 Bilibili 以解锁 1080p"。
4. 选一个画质点 Download,下载管理器(顶栏 Downloads 按钮)实时显示进度。
5. 播放列表会先列出分集。勾选后，每一集都在下载管理器显示：最多 4 集同时解析、8 个任务同时下载。某集失败时可查看原因，点 Retry 只重新解析这一集。
6. 解析时关闭画质窗口会放弃这次请求，即使开启自动下载也不会入队。已经提交的任务不受影响。下载中可点 ✕ 取消;失败或取消后可点 Retry 重试。

## 技术栈

| 层 | 技术 |
|---|---|
| 框架 | Electron 42 + Vite 8 + vite-plugin-electron |
| 渲染器 | React 19 + TypeScript + Tailwind CSS v4 |
| 下载 | youtube-dl-exec(yt-dlp)+ ffmpeg-static |
| 引擎保护 | bytenode(V8 字节码编译 main.js) |

## 项目结构

```
electron/
  main.ts        主进程:BrowserWindow、所有 IPC、下载引擎、设置、网络嗅探(bytenode 编译)
  preload.ts     contextBridge 暴露 window.electronAPI
  inject.ts      作为 webview preload 注入每个页面,渲染悬浮按钮
src/
  App.tsx        单文件 React UI:浏览器外壳 + webview + 下载/设置/画质三个浮层
  shared/types.ts 主进程与渲染器共享的类型契约
  index.css      Tailwind + 自定义动画/滚动条
scripts/
  compile.js     bytenode 编译脚本(仅编译 main.js)
  test_ytdlp.js  yt-dlp 手动冒烟测试
```

## 命令一览

```bash
npm run dev       # 开发(Vite dev server + Electron,HMR)
npm run build     # tsc 类型检查 + vite build
npm test          # 构建并运行离线回归：选流、页面隔离、证书、Cookie 和任务状态
npm run test:desktop # 图形桌面冒烟：本地样片、关窗、分集失败、取消与重试
npm run lint      # ESLint
npm run preview   # 仅预览构建后的渲染器(不启动 Electron)
npm run package   # 完整打包:build -> bytenode -> electron-builder --win --x64
```

## 注意事项与限制

- **仅 Windows x64**:`package.json` 只配置了 `win portable` 目标。
- **HTTPS 与登录态**：内置浏览器保留证书和 CSP 校验；yt-dlp 不忽略证书错误。代理证书不受信任时，应修复证书信任配置，而不是跳过校验。导出的临时 Cookie 文件保留主机、路径和 Secure 范围，只供对应的 yt-dlp 任务使用。
- **选流与嗅探**：所选视频没有内嵌音轨时，优先合并 M4A，其次合并其他独立音轨；源没有独立音轨时保留原视频。后台分集不会借用当前网页的嗅探结果。
- **核心引擎字节码化**:`main.js` 在打包时被编译为 `main.jsc`(V8 字节码),换 Electron 大版本需重新 `npm run package`。
- **DevTools 在生产构建中禁用**:调试请用 `npm run dev` + Vite dev server(渲染器),主进程可临时打开 DevTools 或加 `console.log`。
- 本项目不收集任何数据,设置保存在本地 `userData/`，下载列表只保留在当前会话。

## 免责声明

仅用于下载你有权获取的视频内容,请遵守各站点服务条款与当地著作权法规。作者不对使用方式承担责任。

## License

[MIT](./LICENSE) © 2026 All Down contributors
