# LinkSwift Next

**LinkSwift Next** 是基于开源项目 [hmjz100/LinkSwift](https://github.com/hmjz100/LinkSwift)（© 2022 hmjz100，上游源自 [syhyz1990/baiduyun](https://github.com/syhyz1990/baiduyun) / 油小猴）重构升级的跨端浏览器下载系统，将原本 9,350 行的单文件油猴脚本拆解为 **TypeScript Chrome MV3 扩展 + Go 高并发本地下载引擎 + 离线 `MockDrive` 测试靶场**。

本项目延续原仓库的 [GNU Affero General Public License v3.0 or later](LICENSE)（AGPL-3.0-or-later）开源协议。

---

## 一、核心架构与改造亮点

1. **Chrome MV3 隔离架构（替代单文件油猴注入）**
   - 取消 `unsafeWindow.SL` 全局暴露与 `@connect *` 宽泛网络声明，区分 `classroom`（严格限制 `127.0.0.1/*`）和 `live`（仅列出 9 家目标网盘精确域名）双构建配置。
   - 界面注入采用 **Closed Shadow DOM** 与纯 DOM API（`textContent` / `URL` 协议校验），彻底拦截恶意文件名引发的 DOM XSS；移除 `new Function` 动态执行与第三方外部 CDN 运行时依赖。
   - 后台 Service Worker 通过 `chrome.cookies` 安全提取包括 `HttpOnly` 在内的受控会话凭证，日志模块自动脱敏 `Cookie`、`Authorization` 与签名参数。
   - 内置独立 Popup 与 Side Panel（4 Hz 实时进度条、分片详情、暂停/恢复/取消与导出设置），替代跳转第三方网页配置 RPC 密钥的旧设计。

2. **Go 高并发流式本地下载引擎（替代浏览器内存 Blob 拼装）**
   - 默认通过 **Chrome Native Messaging**（`stdin`/`stdout` 4 字节小端长度前缀 + JSON）按需拉起，**零本地端口监听**；可选开启 `--debug-http` 调试模式（`127.0.0.1` 绑定 + 启动随机 Bearer Secret + `Origin`/`Host` 严格校验）。
   - Probe 阶段发送 `GET Range: bytes=0-0` 校验 `206`、`Content-Range` 与强 `ETag`，不支持分片或 0 字节文件自动安全降级；固定 4 MiB 分片 + 64 KiB 复用写缓冲 + `os.File.WriteAt` 磁盘写入。
   - 严格三级并发上限：**全局 16 / 单源 8 / 单任务 4**；退避重试（`408/429/5xx`）先释放调度槽位再休眠并尊重 `Retry-After`；重定向最多 5 跳且跨 Origin 自动剥离 `Cookie`/`Authorization`/`Referer`。
   - 原子持久化 Checkpoint（先 `Sync` `.part` 分片数据再更新完成位图），支持进程重启后无缝断点续传；完成后校验全文件 `SHA-256`，再通过硬链接或同卷禁止覆盖的重命名发布。

3. **原仓库缺陷修复清单**
   - 修复阿里云盘批量取链响应写入整批文件导致链接覆盖的问题；
   - 修复移动云盘 `Mcloud-Sign` 密钥前导 `"undefined"` 拼接与未定义 `getShareLink` 引用；
   - 修复天翼云盘空选区回退 `undefined` 直接读取 `.length` 报错；
   - 修复迅雷云盘 `get.mirror` 拼写错误（原为 `morror`）与未定义 `getAccessToken` 刷新分支；
   - 修复光鸭云盘空键写入 `localStorage` 与 `init` 传参缺失；
   - 修复百度云盘分享接口 `$bdstoken=` 查询串拼写错误；
   - 修复 `base.setValue` 嵌套对象未初始化赋值及比特彗星 Web UI 异常吞错返回成功的问题。

---

## 二、目录结构与功能覆盖

| 目录 | 说明 |
| :--- | :--- |
| `packages/protocol/` | TypeScript 协议类型、JSON Schema v1 及 TS/Go 共用的合法/非法消息夹具 |
| `packages/extension/` | MV3 扩展源码（Content Script、受限 MAIN 桥接、Service Worker、UI、9+1 适配器、6 个导出选项、单测与 E2E） |
| `engine/` | Go 本地下载引擎（`ipc`、`httpdbg`、`policy`、`probe`、`queue`、`fetch`、`checkpoint`、`verify`）、集成测试与安装脚本 |
| `mock-drive/` | 零重依赖 Node.js 离线模拟网盘靶场（含 OAuth/HttpOnly/Referer/XSS 测试用例、13 种流故障模式与 RPC 桩） |

| 模块范围 | 具体覆盖 |
| :--- | :--- |
| **9 家真实网盘适配器** | 百度网盘、阿里云盘、中国移动云盘、天翼云盘、迅雷云盘、光鸭云盘、夸克网盘、UC 网盘、123 云盘 |
| **1 个离线演示靶场** | `MockDrive`（一等公民适配器，无需真实账号即可完整验收全链路） |
| **6 个导出选项** | Aria2、Motrix（均使用 Aria2 JSON-RPC）、AB Download Manager、IDM、比特彗星（`bc://http/` & Web UI）、CLI（`curl` / `aria2c`） |

---

## 三、快速构建与本地运行（Node.js ≥ 26 & Go ≥ 1.24）

### Windows x64 预编译版（无需 Go）

解压发布附件 `dist-windows-bundle.zip`，在浏览器扩展管理页开启开发者模式，加载包内的 `extension/` 并复制扩展 ID。双击 `install-host.bat` 并粘贴 ID。在扩展的「设置」中展开「安装下载引擎」，点击「重新检测连接」。发布者运行 `npm run build:windows-bundle` 可生成解压目录和 ZIP。

在网盘页选中一个文件后点击 LinkSwift 即可下载。选中多个文件或展开出多个文件时，用批量弹窗勾选要下载的文件。下载模式、外部下载器连接、保存目录与安装指引都在扩展的「设置」中。

默认使用自动模式，外部下载器默认关闭。自动模式优先推送至已配置的外部下载器，其次使用已连接的 Go 下载引擎，最后将直链复制到剪贴板。也可在「设置」中指定 Go 下载引擎或浏览器。浏览器模式使用浏览器的保存设置，遇到依赖自定义请求头或 Cookie 的链接时会请你确认。

### 1. 安装依赖、代码检查与单元测试

```sh
export NPM_CONFIG_CACHE="$PWD/.cache/npm"
npm ci
npm run typecheck
npm run lint
npm run test:unit
npm run build:classroom
npm run build:live
```

### 2. 编译 Go 下载引擎与测试

```sh
export GOCACHE="$PWD/.cache/go-build"
export GOPATH="$PWD/.cache/gopath"
export GOMODCACHE="$PWD/.cache/gomod"

npm run build:engine
(cd engine && go test -race -count=1 ./...)
(cd engine && go test -count=1 -tags=integration ./test/integration/...)
```

> 仓库根目录下提供了 `Dockerfile`，支持通过 `docker buildx build` 进行容器化跨平台复现编译。

### 3. 启动离线 `MockDrive` 并在浏览器体验（以 macOS `ego lite` 为例）

1. 启动离线模拟网盘：
   ```sh
   npm run start:mockdrive
   ```
2. 打开 **`ego lite`**（或 Chrome / Chromium）访问 `chrome://extensions`，开启“开发者模式”，点击“加载已解压的扩展程序”，选择 `packages/extension/dist-classroom` 并复制生成的 **32 位扩展 ID**。
3. 注册 Native Messaging Host（macOS 上 `ego lite 0.6.4.33` 实际读取 `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/`，`--browser ego` 与 `--browser all` 均已自动覆盖该目录）：
   ```sh
   ./engine/scripts/install-host.sh --browser ego <扩展ID>
   ```
   > macOS 上，脚本会把 `linkswift-host` 安装到 `~/Library/Application Support/LinkSwift/bin/`。重新编译引擎后，请再运行一次注册脚本以更新副本。

   > Windows 可在 PowerShell 运行 `./engine/scripts/install-host.ps1 <扩展ID> -Browser all`。
4. 在浏览器中打开终端输出的 `MockDrive` 地址，勾选文件并点击页内 `LinkSwift` 按钮，即可在扩展 Popup / Side Panel 查看实时分片下载进度与导出功能。

---

## 四、端到端自动化验收（E2E）

在 macOS 上，`npm run test:e2e` 默认自动使用 `/Applications/ego lite.app`（以 `--headless=new` 及隔离临时配置运行，不会改动你日常使用的浏览器数据，也无需下载易在 macOS 闪退的 `Google Chrome for Testing.app`）：

```sh
npm run build:classroom
npm run build:engine
npm run test:e2e
```

在 Linux 上默认使用 Playwright Chromium（可通过 `LINKSWIFT_E2E_BROWSER=chrome` 指定已安装 Chrome，或 `LINKSWIFT_E2E_HEADED=1` 打开可视化窗口）：

```sh
export NPM_CONFIG_CACHE="$PWD/.cache/npm"
export PLAYWRIGHT_BROWSERS_PATH="$PWD/.cache/ms-playwright"
npm exec -- playwright install chromium
npm run build:classroom
npm run build:engine
LINKSWIFT_E2E_BROWSER=chromium npm run test:e2e
```

---

## 五、引擎调试模式参数

默认情况下 `engine/bin/linkswift-host` 以 Native Messaging `stdio` 模式运行。若需脱离浏览器调试接口，可手动启用受限调试模式（默认关闭）：

```sh
./engine/bin/linkswift-host --debug-http 127.0.0.1:8765
```

- 启动时会在 `stderr` 仅打印一次随机生成的 Bearer 密钥；
- `POST /v1/rpc` 需携带 `Authorization: Bearer <token>`；
- `GET /v1/events` 升级为 WebSocket 后须在 3 秒内发送 `{"type":"auth","token":"<token>"}` 才可订阅任务进度。
