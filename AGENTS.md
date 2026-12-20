# localtube（LocalTube 定制）项目规范

> GitHub 仓库：https://github.com/successli/localtube （fork 自 `limboy/localtube`）｜ 当前状态：日常工具底座（低维护）｜ 独立仓库开发，跨项目总览在 `fuxi`。

## 项目定位与核心功能

基于上游 `limboy/localtube` 二次定制的 YouTube 频道与播放列表本地客户端（Electron 41 + React/Vite + TypeScript，macOS 13+ arm64），无算法干扰浏览订阅内容，并新增桌面内嵌与独立无头 Web Server（`:8792`）供手机端访问。

- 桌面客户端：Electron + React 界面管理 YouTube 频道、播放列表、本地缓存与书签。
- 内置／独立 Web Server（`:8792`）：新增 `electron/standalone-server.ts` 与一键开关 Web 服务及移动端网页适配，支持在 Mac mini 无头常驻（`node ./electron/dist/standalone-server.js`），经 Tailscale Serve `:8447` 供手机访问并接入北辰。

## 核心目录结构

```text
localtube/
├── electron/
│   ├── main.ts                 # Electron 主进程入口
│   ├── server.ts               # 本地开发/嵌入式视频回环服务（localhost:17422）
│   ├── standalone-server.ts    # 独立无头 Web Server（默认 :8792，支持 LOCALTUBE_PORT / LOCALTUBE_HOST）
│   ├── library.ts / store.ts   # 本地订阅库、状态存储、缓存与 cookies 管理
│   └── ipc.ts / menu.ts        # 进程通信与系统菜单
├── src-web/                    # React + Vite 前端工作区（桌面与移动端网页共用）
├── scripts/                    # 更新与 changelog 生成脚本
└── assets/ / build/            # 图标与打包资源
```

## 文档与进度入口

- 项目说明：`README.md`、`CHANGELOG.md`
- 双机服务与 Tailscale Serve 说明：`/Users/successli/SourceCode/fuxi/system/integrations/services.md`

## 约定与注意事项

- 上游协作：`origin` 为个人 fork（`successli/localtube`），`upstream` 为 `limboy/localtube`；定制代码尽量集中在 `standalone-server.ts` 与移动端适配层，减少合并冲突。
- 双机落位差异：MacBook Air 为完整 Git 仓库（`~/SourceCode/localtube`）；Mac mini `~/SourceCode/localtube` 当前仅部署了无头服务所需精简文件（非 Git 仓），如需同步服务代码需同步更新构建产物。
- 嵌入式播放器绑定说明：`electron/server.ts` 显式监听 `localhost`（非 `127.0.0.1`），因 YouTube 嵌入校验将 `localhost` 视为可信来源而拒绝裸 IP。
- 端口避让：无头 Web 服务固定 `:8792`，Mac mini 经 Tailscale Serve `:8447` 对外发布。

## 项目红线

- 严禁向 `upstream`（`limboy/localtube`）push；个人改动仅在明确授权后推送至 `origin`（`successli/localtube`）。
- 严禁将 `.env`、个人 YouTube cookies、凭据或签名证书提交入库。
- 本地桌面构建使用 `npm run build:local`（ad-hoc，关闭公证），不走带公证凭据的 `npm run build`。

## 常用命令与验证

开发启动（前端 + Electron）：

```bash
npm run dev
```

构建服务端与前端（无头服务部署前）：

```bash
npm run build:server
```

启动独立无头 Web Server（`:8792`）：

```bash
npm run serve
```

本地构建 macOS arm64 应用（免公证）：

```bash
npm run build:local
```
