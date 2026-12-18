[简体中文](./README.md) | [English](./README.en.md)

<div align="center">

<img src="packages/extension/assets/icons/128.png" width="76" height="76" alt="LinkSwift Next 图标" />

# LinkSwift Next

**Chrome MV3 网盘下载扩展 · Go 下载引擎 · 离线 MockDrive 测试环境**

在网盘页面选中文件，用 LinkSwift 批量获取直链，在浏览器侧边栏查看进度、暂停或续传。内置引擎支持分片下载和 SHA-256 校验，也可将任务发送到 Aria2 / Motrix / IDM / BitComet / ABDM。

[![License: AGPL-3.0-or-later](https://img.shields.io/badge/License-AGPL--3.0--or--later-355d90.svg)](LICENSE)
[![Manifest V3](https://img.shields.io/badge/Chrome-Manifest%20V3-355d90.svg)](#二架构设计与核心亮点)
[![TypeScript](https://img.shields.io/badge/Extension-TypeScript-3178c6.svg)](packages/extension)
[![Go 1.24+](https://img.shields.io/badge/Engine-Go%201.24%2B-00add8.svg)](engine)
[![Node 26+](https://img.shields.io/badge/Runtime-Node.js%2026%2B-3c873a.svg)](package.json)

[下载最新版](https://github.com/yanamianna0501/linkswift-next/releases/latest) · [界面演示](#一界面演示) · [核心亮点](#二架构设计与核心亮点) · [支持范围](#三目录结构与功能覆盖) · [源码构建](#四源码构建与打包) · [端到端测试](#五端到端自动化验收e2e) · [调试模式](#六引擎调试模式参数)

<br />

<img src="docs/screenshots/hero-showcase.png" alt="LinkSwift Next 界面总览：网盘页内批量弹窗、侧边栏实时下载队列与深色模式设置中心" width="100%" />

</div>

> **开源致谢与协议说明**  
> **LinkSwift Next** 基于开源项目 [hmjz100/LinkSwift](https://github.com/hmjz100/LinkSwift)（© 2022 hmjz100，上游源自 [syhyz1990/baiduyun](https://github.com/syhyz1990/baiduyun) / 油小猴）重构升级，延续原仓库的 [GNU Affero General Public License v3.0 or later](LICENSE)（AGPL-3.0-or-later）开源协议。

## ⚡ 30 秒快速开始（预编译发布包，无需 Go / Node）

1. **[下载最新发布包](https://github.com/yanamianna0501/linkswift-next/releases/latest)**，按系统和处理器选择附件，完整解压到准备长期保留的目录。

   | 系统 | GitHub Releases 附件 |
   | --- | --- |
   | Windows x64 | `linkswift-next-<版本>-windows-amd64.zip` |
   | macOS · Apple 芯片 | `linkswift-next-<版本>-darwin-arm64.tar.gz` |
   | macOS · Intel | `linkswift-next-<版本>-darwin-amd64.tar.gz` |
   | Linux x64 | `linkswift-next-<版本>-linux-amd64.tar.gz` |
   | Linux ARM64 | `linkswift-next-<版本>-linux-arm64.tar.gz` |

2. **加载扩展。** 在 Chrome / Chromium 128+ 打开 `chrome://extensions`（Edge 用 `edge://extensions`，Brave 用 `brave://extensions`）。开启**开发者模式**，点击**加载已解压的扩展程序**，选择包内的 **`extension/`** 文件夹。
3. **注册下载引擎。** Windows 双击 **`install-host.bat`**。macOS / Linux 在解压目录打开终端，运行 **`./engine/scripts/install-host.sh`**。脚本自动识别扩展 ID，找到一个时直接注册。打开 LinkSwift → **安装下载引擎** → **重新检测连接**，确认显示「下载引擎已连接」。

**识别到多个 ID** 时，按编号选择当前扩展。未找到时，按提示输入扩展管理页上的 32 位 ID。macOS / Linux 自动识别需要 `jq` 或 Python 3。

<details>
<summary>安装位置、手动指定 ID 与更新方法</summary>

- **Windows** 默认将引擎复制到 `%LOCALAPPDATA%\LinkSwift\bin\linkswift-host.exe`。在命令提示符中运行 `install-host.bat EXTENSION_ID -Browsers chrome,edge` 可指定 ID 和浏览器。默认合并已有授权，可用 `-ReplaceOrigins` 替换。加 `-InPlace` 则直接使用解压目录内的引擎。
- **macOS** 将引擎复制到 `~/Library/Application Support/LinkSwift/bin/`。**Linux** 直接运行解压目录中的 `engine/bin/linkswift-host`，请保留该文件。两者都支持 `./engine/scripts/install-host.sh --browser chrome EXTENSION_ID`，也可用 `--user-data-dir` 指定浏览器数据目录。请将 `EXTENSION_ID` 换成实际 ID。
- **macOS / Linux 授权**默认合并每份清单中的 `allowed_origins`（需要 `jq`、Python 3 或 Node.js 之一）。如需仅保留当前 ID，请加 `--replace`。
- **更新或移动**时，浏览器仍需读取 `extension/`。建议保留原路径，更新后在扩展管理页重新加载并再次运行注册脚本。移动扩展目录可能改变 ID，此时请从新路径加载并重新注册。

</details>

## 一、界面演示

> 以下均为真实 Chromium + MV3 扩展 + `MockDrive` 渲染截图，随 GitHub 浅色 / 深色主题自动切换。

### 1. 网盘页内注入与批量下载弹窗

在支持的网盘页面工具栏内通过 **Closed Shadow DOM** 注入 `LinkSwift` 入口；单文件一键触发下载，未连接下载器时可回退到复制直链。含访问令牌的直链需要确认。多文件按批次展示取链结果，可暂停、继续或停止后续解析，也可先下载已经解析的文件。所有文件名均以纯 `textContent` 渲染（下图中 `<img src=x onerror=window.__xss=1>` 按字面量安全显示，不会被解析成 HTML）。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/batch-modal-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/batch-modal-light.png" />
  <img src="docs/screenshots/batch-modal-light.png" alt="网盘页内注入工具条与 Closed Shadow DOM 批量下载弹窗" width="100%" />
</picture>

### 2. 侧边栏实时下载队列与分片详情

内置独立 Popup 与 Side Panel，通过扩展端口接收增量更新，显示下载进度、速率、剩余时间与分片计数，支持暂停 / 继续 / 取消与分页查看每个分片的字节区间、传输状态和重试次数。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/queue-chunks-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/queue-chunks-light.png" />
  <img src="docs/screenshots/queue-chunks-light.png" alt="侧边栏实时下载队列与分片详情弹窗" width="100%" />
</picture>

### 3. 一站式设置中心与引擎连接引导

统一收敛下载模式、外部下载器 RPC（Aria2 / Motrix / ABDM / IDM / BitComet）实时连通测试、Go 引擎状态检测与跨平台注册指引、系统目录选择及吸底保存栏，不再跳转外部第三方网页配置密钥。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/settings-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/settings-light.png" />
  <img src="docs/screenshots/settings-light.png" alt="设置中心：下载路由、Motrix RPC 连接测试、Go 引擎状态与吸底保存栏" width="100%" />
</picture>

### 4. 离线 MockDrive 靶场与本地 OAuth 授权流

自带无第三方运行时依赖的 `MockDrive` 离线模拟网盘，完整模拟 10 家网盘路由、HttpOnly Cookie、Referer 校验、故障注入与严格 CSP（`style-src 'self'`）下的本地 OAuth 授权确认流，无需真实网盘账号即可端到端验收。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/mockdrive-oauth-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/mockdrive-oauth-light.png" />
  <img src="docs/screenshots/mockdrive-oauth-light.png" alt="MockDrive 离线模拟网盘与本地 OAuth 授权页" width="100%" />
</picture>

---

## 二、架构设计与核心亮点

```mermaid
flowchart LR
  subgraph Browser["Chrome / Chromium (MV3)"]
    CS["Content Script\nClosed Shadow DOM 工具条与批量弹窗"]
    UI["Popup / Side Panel\n增量队列 · 分片详情 · 设置中心"]
    SW["Service Worker\n9+1 适配器 · chrome.cookies · 路由调度"]
    CS <--> SW
    UI <--> SW
  end

  SW -- "Native Messaging (stdio)\n零本地端口监听" --> Engine["Go 下载引擎 (linkswift-host)\n4–64 MiB 自适应请求 · 批量断点 · 有序 SHA-256"]
  SW -- "可选本地 RPC" --> RPC["外部下载器\nAria2 · Motrix · ABDM · IDM · BitComet"]
  SW -- "自动模式回退（无可用引擎）" --> Fallback["剪贴板直链 & 手动复制框"]
  SW -- "显式选择 / 按需导出" --> Direct["浏览器下载 · 页内复制 CLI（curl / aria2c）"]
  Engine -- "Range 分片流式拉取" --> Drive["真实网盘 / 离线 MockDrive"]
```

### 1. Chrome MV3 隔离架构（替代单文件油猴注入）
- **最小权限隔离**：取消 `unsafeWindow.SL` 全局暴露与 `@connect *` 宽泛声明，提供 `classroom`（严格限定 `127.0.0.1/*`）与 `live`（仅列出 9 家目标网盘精确域名，并将 `http://127.0.0.1/*` 设为可选权限，在保存或测试本地 RPC / 调试通道时按需授权）双构建配置。
- **DOM XSS 防护**：注入界面采用 **Closed Shadow DOM** 与纯 DOM API（`textContent` / `URL` 协议白名单校验），移除 `new Function` 动态执行与第三方外部 CDN 运行时依赖。
- **凭证安全与日志脱敏**：后台 Service Worker 通过 `chrome.cookies` 安全提取包括 `HttpOnly` 在内的受控会话凭证，日志模块自动脱敏 `Cookie`、`Authorization` 与签名参数。
- **流式体验闭环**：默认采用**自动模式**——优先推送至已配置的外部下载器（支持开启**外部下载器离线时自动降级到 Go 引擎**，并可按网盘独立覆盖路由），其次使用已连接的 Go 下载引擎，若均不可用则自动复制普通直链至剪贴板（写入受限时展示手动复制框）；亦可在设置中显式切换为 Go 引擎或浏览器下载，并支持在页内单条复制或一键导出整批 `aria2c -i` / Bash / PowerShell 脚本。
- **队列与通知体验**：侧边栏/弹窗支持按文件名搜索、按网盘与状态筛选、快捷限速切换、全部暂停/继续、清空历史、任务置顶优先、传输模式与校验哈希徽章展示（支持一键复制哈希）、完成后受限「定位文件」及按需授权的可选桌面通知（`optional_permissions: ["notifications"]`）。
- **页内批量筛选与归档**：批量弹窗支持关键词搜索、自动提取扩展名快捷筛选、反选与文件大小展示；支持按网盘/日期自动归档子目录模板与文件冲突策略（自动重命名 / 跳过已存在且匹配的文件 / 覆盖已有文件）。
- **远程 Aria2、诊断排错与双语界面**：`live` 构建在保持默认最小权限的前提下，支持按需授权局域网或 HTTPS 远程 Aria2 / Motrix；内置 `zh-CN` / `en` 动态切换、配置导入导出（默认脱敏不含密钥）、引擎版本与能力握手（`get_info`）以及一键导出脱敏诊断包。

#### 批量解析、复制与恢复下载

- **大文件夹**。百度个人网盘和阿里云盘先枚举目录，再分批获取直链。阿里云盘每批最多 3 个文件，夸克和 UC 每批最多 15 个文件，相邻批次至少间隔 1 秒。暂停会等待当前批次返回，停止会保留已经显示的结果。关闭弹窗会停止后续解析，已提交的下载继续运行。
- **复制确认**。直链含可识别的访问令牌参数，或导出的命令包含 Cookie、Authorization 时，扩展会先提示。确认后才把对应文本发到页内工具栏。剪贴板和终端可能保留复制内容，请勿分享。扩展无需读取系统剪贴板。
- **跨重启续传**。在同一浏览器配置中打开下载队列，扩展会按任务 ID 向已连接的 Go 引擎查询断点。打开原网盘页面并登录，分享文件请打开原分享地址，再点击「继续」。网盘要求重新授权或重新勾选文件时，先在原页完成操作。能否复用已有分片取决于引擎对源文件、强 ETag 与本地分片的校验。
- **直链过期**。支持刷新直链的网盘在引擎报告 `AUTH_EXPIRED` 且原标签页仍可用时，每个任务最多自动刷新一次。仍然失败时，请检查登录状态后手动继续。
- **数据留存**。仅为普通窗口中的未完成引擎任务保留本地恢复索引，包括任务 ID、文件信息、网盘来源、保存路径和必要的文件标识。分享页地址以 SHA-256 摘要匹配。索引不保存下载直链、Cookie、授权头或分享令牌。完成和取消时删除索引，失败任务保留以便重试。当前会话最多保留 1,024 条完成或取消记录，每次显示 50 条。
- **进度更新**。下载中的普通进度按 500 ms 合并写入会话存储，每次只写变化的任务。暂停、失败、完成等状态切换立即保存。侧边栏和弹窗打开时先读取队列快照，之后只接收发生变化的任务。

### 2. Go 高并发流式本地下载引擎（替代浏览器内存 Blob 拼装）
- **按需拉起、零常驻端口**：默认经 **Chrome Native Messaging**（`stdin`/`stdout` 4 字节小端长度前缀 + JSON）通信；仅在手动传入 `--debug-http` 时启用受限回环调试通道（`127.0.0.1` 绑定 + 启动随机 Bearer Secret + `Origin`/`Host` 校验）。
- **自适应分片**。引擎通过 `GET Range: bytes=0-0` 探测文件长度和强 `ETag`，不满足分片条件时使用单流下载。分片请求从 4 MiB 起步，根据文件大小和实测吞吐量合并相邻缺失区间，每次最多 64 MiB。数据按最多 256 KiB 聚合后通过 `WriteAt` 写入。侧边栏和断点位图继续按 4 MiB 计数，兼容旧断点，一个 HTTP 请求可以对应多个分片。
- **自适应并发与限速代理**：默认均衡档位为全局 16 / 单源 8 / 单任务 1–4 并发，并支持通过 `set_config` 在运行时热切换**保守 / 均衡 / 激进**三档并发、开启全局令牌桶带宽限速、配置任务高优先级调度，以及配置直连 / 系统代理 / 自定义 HTTP(S) 与纯标准库 SOCKS5 代理。遇到可重试错误、持续高延迟或延迟上升伴随吞吐下降时降低并发，连续成功后逐步恢复。退避期间释放调度槽位，遇到 `429` 或有效的 `Retry-After` 时也暂停为该任务分派新分片。支持多镜像源（`mirrors[]`）自动故障转移，重定向最多 5 跳，跨 Origin 自动剥离 `Cookie`、`Authorization` 和 `Referer`。
- **空间预检与批量断点**：启动下载前先检测目标卷可用空间（不足时返回 `DISK_FULL`）。同一请求内每完成一个 4 MiB 分片即可加入断点批次。每批最多 64 MiB，从首个分片入批起计时 150 ms，达到任一阈值即提交。暂停和传输结束也会提交剩余批次。引擎先同步 `.part`，再原子替换断点并报告已提交进度。异常退出后，未提交的部分需要重新下载。续传时检查资源身份与强 `ETag`。
- **多算法有序校验与冲突策略**：下载期间从临时文件开头按顺序计算 SHA-256，并在提供显式 `expectedHash`（支持 `sha256` / `md5` / `sha1`）时于同一次流式读取中完成摘要校验。分片乱序到达时只读取已提交的连续区间，续传会重新校验已有数据，单流重试会重置校验。最后按任务冲突策略（`rename` 默认同卷独占重命名 / `skip` 校验命中跳过 / `overwrite` 原子覆盖）发布文件，并仅允许对引擎自身已发布完成的任务执行安全的跨平台 `reveal_in_folder`。

<details>
<summary><strong>查看原仓库历史缺陷修复清单（7 项）</strong></summary>

1. 修复阿里云盘批量取链响应写入整批文件导致链接覆盖的问题；
2. 修复移动云盘 `Mcloud-Sign` 密钥前导 `"undefined"` 拼接与未定义 `getShareLink` 引用；
3. 修复天翼云盘空选区回退 `undefined` 直接读取 `.length` 报错；
4. 修复迅雷云盘 `get.mirror` 拼写错误（原为 `morror`）与未定义 `getAccessToken` 刷新分支；
5. 修复光鸭云盘空键写入 `localStorage` 与 `init` 传参缺失；
6. 修复百度云盘分享接口 `$bdstoken=` 查询串拼写错误；
7. 修复 `base.setValue` 嵌套对象未初始化赋值及比特彗星 Web UI 异常吞错返回成功的问题。

</details>

---

## 三、目录结构与功能覆盖

| 目录 | 说明 |
| :--- | :--- |
| `packages/protocol/` | TypeScript 协议类型、JSON Schema v1 及 TS / Go 共用的合法与非法消息夹具 |
| `packages/extension/` | MV3 扩展源码（Content Script、受限 MAIN 桥接、Service Worker、UI、9+1 适配器、6 种导出器、单测与 E2E） |
| `engine/` | Go 本地下载引擎（`ipc`、`httpdbg`、`policy`、`probe`、`queue`、`fetch`、`checkpoint`、`verify`）、集成测试与跨平台注册脚本 |
| `mock-drive/` | 无第三方运行时依赖 Node.js 离线模拟网盘靶场（OAuth / HttpOnly / Referer / XSS 用例、13 种流故障模式与 RPC 桩） |
| `docs/screenshots/` | README 真实浏览器演示截图（浅色 / 深色双主题） |

| 模块范围 | 具体覆盖 |
| :--- | :--- |
| **9 家真实网盘适配器** | 百度网盘、阿里云盘、夸克网盘、天翼云盘、迅雷云盘、中国移动云盘、UC 网盘、123 云盘、光亚网盘（Guangya，扩展内显示为「光鸭云盘」） |
| **1 个离线演示靶场** | `MockDrive`（一等公民适配器，无需真实账号即可完整验收全链路） |
| **6 种外部导出方式** | Aria2、Motrix（Aria2 JSON-RPC）、AB Download Manager（ABDM）、IDM、BitComet 比特彗星（Web UI 推送；模块另内置 `bc://http/` 链接生成函数）、CLI（页内「复制命令」导出 `curl` / `aria2c`） |

---

## 四、源码构建与打包

开发环境需要 Node.js ≥ 26 和 Go ≥ 1.24。只需安装扩展和引擎时，直接使用[预编译发布包](https://github.com/yanamianna0501/linkswift-next/releases/latest)。

### 维护者打包

- `npm run build:windows-bundle` 在本地生成 `dist-windows-bundle/` 和同名 ZIP，校验 Windows x64 可执行文件及压缩包内的文件哈希。
- `npm run build:release-bundle -- --target=darwin-arm64` 在 `dist-release/` 生成带版本号的目录和压缩包。目标可选 `darwin-arm64`、`darwin-amd64`、`linux-amd64`、`linux-arm64`、`windows-amd64`。
- 推送与 `package.json` 版本匹配的 `v<版本>` 标签后，[发布工作流](.github/workflows/release.yml) 会在 CI 和校验通过后发布快速开始中列出的五个压缩包及 `SHA256SUMS.txt`。

### 从源码运行

#### 1. 安装依赖、代码检查与构建扩展

```sh
export NPM_CONFIG_CACHE="$PWD/.cache/npm"
npm ci
npm run typecheck
npm run typecheck:scripts
npm run lint
npm run test:unit
npm run build:classroom
npm run build:live
```

#### 2. 编译 Go 下载引擎并运行全量验证

```sh
export GOCACHE="$PWD/.cache/go-build"
export GOPATH="$PWD/.cache/gopath"
export GOMODCACHE="$PWD/.cache/gomod"

npm run build:engine
npm run verify
(cd engine && go test -race -count=1 ./...)
(cd engine && go test -count=1 -tags=integration ./test/integration/...)
```

> - 本地平台二进制输出到 `engine/bin/`，交叉编译产物按 `engine/bin/<GOOS>-<GOARCH>/` 隔离存放。
> - 仓库根目录提供 [Dockerfile](Dockerfile)，可用 `docker buildx build --platform linux/amd64 --output type=local,dest=engine/bin/linux-amd64 .` 导出静态产物。离线构建需预先在构建器中缓存 `golang:1.27.4` 基础镜像。

#### 3. 启动离线 `MockDrive` 并在浏览器体验（macOS / Linux / Windows）

1. 启动离线模拟网盘：
   ```sh
   npm run start:mockdrive
   ```
2. 打开 **`ego lite`**（或 Chrome / Chromium）访问 `chrome://extensions`，开启**开发者模式**：
   - 本地 `MockDrive` 靶场体验加载 `packages/extension/dist-classroom`；
   - 真实网盘环境加载 `packages/extension/dist-live`；
   - 课堂版请记下其 **32 位扩展 ID**，正式版可先尝试自动识别。
3. 按使用场景连接引擎。

   **本地 MockDrive** 请单独启动带回环授权的调试进程。将命令中的 `EXTENSION_ID` 替换为 classroom 扩展 ID，Windows 使用 `.\engine\bin\linkswift-host.exe`。

   ```sh
   ./engine/bin/linkswift-host --debug-http 127.0.0.1:17300 --allow-loopback --debug-origin chrome-extension://EXTENSION_ID
   ```

   在扩展设置中勾选「启用本地回环调试通道」，将服务地址设为 `http://127.0.0.1:17300`，填入终端打印的 `token` 并保存。演示结束后停止该进程，关闭调试通道。

   **真实网盘** 使用默认网络策略，注册 Native Messaging Host。以下示例中，将 `EXTENSION_ID` 换成实际 ID，省略该参数时自动识别。

   ```sh
   # macOS（支持 chrome / chromium / edge / brave / ego / all）
   ./engine/scripts/install-host.sh --browser ego EXTENSION_ID

   # Linux（支持 chrome / chromium / edge / brave / ego / all，或指定 --user-data-dir <目录>）
   ./engine/scripts/install-host.sh --browser chrome EXTENSION_ID

   # Windows PowerShell（支持 chrome / chromium / edge / brave / all）
   ./engine/scripts/install-host.ps1 EXTENSION_ID -Browser all
   ```
   > - macOS 上脚本会将 `linkswift-host` 复制至 `~/Library/Application Support/LinkSwift/bin/`，重新编译引擎后请再次执行注册脚本更新副本。
   > - 使用「选择下载目录」功能时，macOS 依赖系统 `osascript`，Windows 依赖 Shell/PowerShell 目录弹窗，Linux 需在图形会话中安装 `zenity`、`kdialog` 或 `qarma`。
   > - 每次切换 `dist-classroom` 与 `dist-live` 或移动扩展目录导致扩展 ID 变化时，请用当前 ID 重新注册（或确认两者的 ID 均在 `allowed_origins` 中）。
4. 在浏览器打开终端输出的 `MockDrive` 地址，勾选文件并点击页内 `LinkSwift` 按钮，即可在 Popup / Side Panel 查看实时分片下载进度与外部导出功能。

---

## 五、端到端自动化验收（E2E）

`npm run test:e2e` 会通过 `pretest:e2e` 自动重建 `classroom`、`live` 扩展包与本机 `linkswift-host` 二进制。测试运行时自动创建隔离的临时 `HOME` / `XDG_CONFIG_HOME`、临时配置目录及动态 `org.linkswift.e2e_<uuid>` 宿主名，**不会改写用户的日常浏览器数据或系统 Native Messaging 注册清单**：

```sh
# 默认使用 Playwright 内置 Chromium
export NPM_CONFIG_CACHE="$PWD/.cache/npm"
export PLAYWRIGHT_BROWSERS_PATH="$PWD/.cache/ms-playwright"
npm exec -- playwright install chromium
npm run test:e2e

# macOS 可选使用本地 /Applications/ego lite.app（无头模式）
LINKSWIFT_E2E_BROWSER=ego npm run test:e2e
# 可视化调试可追加 LINKSWIFT_E2E_HEADED=1
```

> 注：Chrome 137+ 正式版限制 `--load-extension` 侧载，请使用 Playwright `chromium` 或 macOS `ego`。依赖 Native Messaging 宿主的 8 个用例仅在 macOS / Linux 运行，Windows 跳过这 8 个用例。

---

## 六、引擎调试模式参数

Native Messaging 和 `--debug-http` 默认都禁止下载到回环、内网、链路本地及保留地址。`--allow-loopback` 单独授权回环，`--allow-private-network` 单独授权 RFC 1918、IPv6 ULA 和 CGNAT。两项授权仅对本次进程生效。直连时引擎检查全部 DNS 结果并连接通过检查的 IP。使用代理时引擎检查目标 URL 中的主机名和 IP 字面量，代理负责解析域名并限制其实际可达地址。国际化域名请使用 ASCII IDNA A-label 形式。

默认情况下 `engine/bin/linkswift-host` 以 Native Messaging `stdio` 模式运行（可用 `--version` 查看版本，或传入 `--proxy <system|http://...|https://...|socks5://...>` 指定默认代理）。若需脱离浏览器调试本地接口，可手动启用受限回环调试模式（默认关闭）：

```sh
./engine/bin/linkswift-host --debug-http 127.0.0.1:8765 \
  --debug-origin http://127.0.0.1:3000
```

- 启动时仅在 `stderr` 打印一次随机生成的 Bearer 密钥；
- 服务端严格校验请求 `Host` 必须为 `127.0.0.1:<port>`，且必须携带唯一 `Origin` 头（未传 `--debug-origin` 时仅放行 `chrome-extension://<32位ID>`，传入后仅放行白名单源）；
- `POST /v1/rpc` 需携带 `Authorization: Bearer <token>`（例如 `curl -H "Host: 127.0.0.1:8765" -H "Origin: http://127.0.0.1:3000" -H "Authorization: Bearer <token>" -H "Content-Type: application/json" -d '{"v":1,"id":"e5e58bea-f856-44f5-a294-aa8ac3bd1a19","op":"get","jobId":"379aad94-bb70-465c-aa6b-000061d93523"}' http://127.0.0.1:8765/v1/rpc`）。将 `jobId` 换成实际任务 ID，示例 ID 未命中时返回 `NOT_FOUND`。
- `GET /v1/events` 每个服务最多接纳 32 个 WebSocket 连接，其中最多 8 个待认证。超限时升级前返回 HTTP 429。升级后须在 3 秒内发送 `{"type":"auth","token":"<token>"}` 才可订阅任务进度，并附带服务端心跳与空闲超时清理。
