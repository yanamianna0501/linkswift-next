[简体中文](./README.md) | [English](./README.en.md)

<div align="center">

<img src="packages/extension/assets/icons/128.png" width="76" height="76" alt="LinkSwift Next icon" />

# LinkSwift Next

**A Chrome MV3 extension and Go download engine for nine cloud drives**

Select files on a drive page, fetch links in batches and track downloads in the side panel. Resume interrupted transfers, verify SHA-256 hashes or send jobs to Aria2, Motrix, IDM, BitComet or AB Download Manager (ABDM).

<img src="docs/screenshots/hero-showcase.png" alt="LinkSwift Next batch downloads, side panel and settings" width="100%" />

</div>

Based on [hmjz100/LinkSwift](https://github.com/hmjz100/LinkSwift) (© 2022 hmjz100), originally derived from [syhyz1990/baiduyun](https://github.com/syhyz1990/baiduyun). Licensed under [AGPL-3.0-or-later](LICENSE).

## ⚡ 30-second Quick Start

1. **[Download the latest release](https://github.com/yanamianna0501/linkswift-next/releases/latest)** and extract the entire archive to a permanent folder. The extension and engine are prebuilt. You don't need Go or Node.js.

   | Platform | Release asset |
   | --- | --- |
   | Windows x64 | `linkswift-next-<version>-windows-amd64.zip` |
   | macOS on Apple silicon | `linkswift-next-<version>-darwin-arm64.tar.gz` |
   | macOS on Intel | `linkswift-next-<version>-darwin-amd64.tar.gz` |
   | Linux x64 | `linkswift-next-<version>-linux-amd64.tar.gz` |
   | Linux ARM64 | `linkswift-next-<version>-linux-arm64.tar.gz` |

2. **Load the extension.** Open `chrome://extensions` in Chrome or Chromium 128+, `edge://extensions` in Edge or `brave://extensions` in Brave. Enable **Developer mode**, click **Load unpacked** and select the extracted **`extension/`** folder.
3. **Register the engine.** On Windows, double-click **`install-host.bat`**. On macOS or Linux, open a terminal in the extracted folder and run **`./engine/scripts/install-host.sh`**. Open LinkSwift → **Install download engine** → **Check again** and look for **Engine connected**.

The installer automatically selects a single matching extension ID. If several match, choose a number. If none match, enter the 32-letter ID from your browser's extensions page. On macOS and Linux, detection uses `jq` or Python 3.

<details>
<summary>Install paths and manual registration</summary>

- Windows copies the engine to `%LOCALAPPDATA%\LinkSwift\bin\linkswift-host.exe`. Use `install-host.bat EXTENSION_ID -Browsers chrome,edge` to specify an ID and browsers. Add `-InPlace` to run the extracted engine directly.
- macOS copies the engine to `~/Library/Application Support/LinkSwift/bin/`. Linux runs the extracted `engine/bin/linkswift-host` directly. Both accept `./engine/scripts/install-host.sh --browser chrome EXTENSION_ID`. Replace `EXTENSION_ID` with your actual ID.
- The installer keeps existing extension IDs by default. On macOS and Linux, merging an existing manifest requires `jq`, Python 3 or Node.js. To keep only the current ID, add `--replace` on macOS or Linux, or `-ReplaceOrigins` on Windows.
- Keep `extension/` in place. Moving it can change the ID. If you move it, load the new folder and rerun the installer.

</details>

## Supported drives

Baidu Netdisk (百度网盘), Aliyun Drive / Alipan (阿里云盘), Quark (夸克网盘), Tianyi Cloud (天翼云盘), Xunlei (迅雷云盘), China Mobile Cloud (中国移动云盘), UC Drive (UC 网盘), 123Pan (123 云盘) and Guangya (光鸭云盘).

## Using LinkSwift

**Select files and click LinkSwift** in the drive toolbar. Filter the batch by name or extension. You can start downloading resolved files while the rest of the links are still loading.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/batch-modal-dark.png" />
  <img src="docs/screenshots/batch-modal-light.png" alt="Batch link results in the drive page" width="100%" />
</picture>

**Open the side panel** to pause, resume or cancel a job and inspect individual chunks. After a restart, reopen the original drive or share page and sign in before resuming.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/queue-chunks-dark.png" />
  <img src="docs/screenshots/queue-chunks-light.png" alt="Live queue and chunk progress" width="100%" />
</picture>

**Choose a downloader in Settings.** The built-in engine uses Native Messaging over standard input and output, with no listening port by default. You can also test an external downloader, use browser downloads or export commands for `curl` and `aria2c`. Keep links and commands containing credentials private.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/settings-dark.png" />
  <img src="docs/screenshots/settings-light.png" alt="Download settings and connection checks" width="100%" />
</picture>

## Development

With Node.js 26+ and Go 1.24+, run `npm ci` and `npm run verify`. Build a release with `npm run build:release-bundle -- --target=linux-amd64` or use `npm run build:windows-bundle` for a local Windows x64 ZIP.

To try the UI offline, run `npm run build:classroom` and `npm run start:mockdrive`. Load `packages/extension/dist-classroom/` and visit the printed URL. The screenshots use this local test drive. See the [architecture diagram](./README.md#二架构设计与核心亮点) and [source build guide](./README.md#四源码构建与打包) for details.

For local MockDrive downloads, run `npm run build:engine` in another terminal. Replace `EXTENSION_ID` with the classroom extension ID and start the host with loopback access for this process only.

```sh
./engine/bin/linkswift-host --debug-http 127.0.0.1:17300 --allow-loopback --debug-origin chrome-extension://EXTENSION_ID
```

Enable loopback debugging in the extension settings, enter `http://127.0.0.1:17300` and the printed token, then save. Stop the process and disable debugging when done.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/mockdrive-oauth-dark.png" />
  <img src="docs/screenshots/mockdrive-oauth-light.png" alt="Local OAuth approval in MockDrive" width="100%" />
</picture>
