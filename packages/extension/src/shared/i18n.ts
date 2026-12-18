import type { Settings } from '../worker/settings';

// Chinese strings double as the fallback for older workers and unknown errors.
const english: Record<string, string> = {
  '百度网盘': 'Baidu Drive', '阿里云盘': 'Aliyun Drive', '中国移动云盘': 'China Mobile Cloud', '天翼云盘': 'Tianyi Cloud',
  '迅雷云盘': 'Xunlei', '光鸭云盘': 'Guangya', '夸克网盘': 'Quark', 'UC 网盘': 'UC Drive', '123 云盘': '123Pan',
  '保存为文件': 'Save as file', '确认下载脚本': 'Confirm download',
  '脚本包含 Cookie 或访问令牌，下载后会以明文保存。请勿分享。':
    'This script contains cookies or access tokens. The file will store them in plain text. Do not share it.',
  '打开侧边栏': 'Open side panel', '无法打开侧边栏。': 'Could not open the side panel.',
  '下载队列': 'Downloads', '设置': 'Settings', '当前队列为空': 'No downloads yet',
  '在网盘页面勾选文件，然后点击 LinkSwift 添加下载。': 'Select files in your drive, then click LinkSwift to download.',
  '搜索文件名或路径': 'Search files or paths', '全部网盘': 'All providers', '全部状态': 'All statuses',
  '进行中': 'Active', '没有匹配的任务': 'No matching downloads', '不限速': 'Unlimited',
  '全部暂停': 'Pause all', '全部继续': 'Resume all', '清除历史': 'Clear history',
  '清除已完成和已取消的任务': 'Clear completed and canceled downloads',
  '排队中': 'Queued', '探测中': 'Probing', '下载中': 'Downloading', '已暂停': 'Paused',
  '需要重新获取直链': 'Source required', '校验中': 'Verifying', '已完成': 'Completed', '失败': 'Failed',
  '已取消': 'Canceled', '等待中': 'Pending', '任务缺失': 'Missing', '正在取消': 'Canceling', '等待引擎': 'Waiting for engine',
  '正在等待下载引擎响应': 'Waiting for a response from the engine', '引擎连接已断开': 'Engine disconnected',
  '扩展无法保存任务状态，请检查浏览器存储空间': 'Cannot save job state. Check browser storage.',
  '请打开原网盘或分享页，登录后点击继续': 'Open the original drive or share, sign in and resume.',
  '请打开原网盘或分享页，登录后重新提交': 'Open the original drive or share, sign in and resubmit.',
  '请求参数无效': 'Invalid request', '引擎拒绝访问该地址': 'Access denied by the engine',
  '下载任务或文件不存在': 'Download or file not found', '本地文件名冲突': 'File name conflict',
  '登录状态或直链已过期': 'Session or link expired', '源文件已变更': 'Source file changed',
  '分片范围异常': 'Invalid chunk range', '重试次数已用尽': 'Retry limit reached',
  '磁盘读写或状态异常': 'Disk or state error', '磁盘空间不足': 'Disk full. Free up space and resume.',
  '文件校验失败（SHA-256 不一致）': 'Verification failed (SHA-256 mismatch)',
  '重新提交': 'Resubmit', '正在重新提交…': 'Resubmitting…', '移除': 'Remove', '正在移除…': 'Removing…',
  '取消请求保存失败，请重试取消': 'Could not save the cancellation request. Retry cancel.',
  '重试取消': 'Retry cancel', '正在取消…': 'Canceling…', '暂停': 'Pause', '正在暂停…': 'Pausing…',
  '继续': 'Resume', '正在继续…': 'Resuming…', '取消': 'Cancel', '分片详情': 'Chunk details',
  '定位文件': 'Reveal in folder', '置顶优先': 'Prioritize', '取消置顶': 'Reset priority',
  '高优先级': 'High priority', '已跳过已有文件': 'Skipped existing file', '已验证': 'Verified',
  '复制哈希': 'Copy hash', '已复制': 'Copied', '复制哈希失败。': 'Could not copy the hash.',
  '保存为': 'Saved as', '保存目录': 'Folder', '相对目录': 'Relative path',
  '重试': 'Retry', '返回首页': 'First', '上一页': 'Previous', '下一页': 'Next', '关闭': 'Close',
  '正在加载分片…': 'Loading chunks…', '暂无分片信息': 'No chunk information', '无法获取分片详情。': 'Could not load chunks.',
  '正在重新连接下载队列…': 'Reconnecting to the queue…', 'LinkSwift 暂不可用。': 'LinkSwift is unavailable.',
  '立即重连': 'Reconnect now',
  '扩展界面与后台服务版本不匹配，无法执行此操作。': 'This action requires matching UI and background worker versions.',
  '扩展界面与后台服务版本不匹配。请在浏览器扩展管理页（chrome://extensions）重新加载 LinkSwift，然后重新打开弹窗或侧边栏。':
    'The extension UI and background worker versions differ. Reload LinkSwift on the browser extensions page (chrome://extensions), then reopen the popup or side panel.',
  '下载队列数据格式无效。': 'Invalid download queue data.',
  '等待下载队列快照超时。': 'Timed out waiting for the queue snapshot.',
  '任务队列恢复失败，请检查扩展存储后重试。': 'Could not restore the queue. Check extension storage and retry.',
  '无法打开文件所在目录。': 'Could not open the folder.', '无法更新优先级。': 'Could not change priority.',
  '引擎无法更新队列。': 'Could not update the queue.', '无法清除下载历史。': 'Could not clear history.',
  '任务状态保存失败，请检查扩展存储空间后重试。': 'Could not save job state. Check extension storage and retry.',
  '请打开原网盘或分享页，确认已登录，再点击继续。': 'Open the original drive or share, sign in and resume.',
  '引擎无法更新该任务状态。': 'The engine could not update this job.',
  '下载引擎待检测': 'Engine not checked', '安装下载引擎': 'Install download engine',
  'Windows 命令提示符': 'Windows Command Prompt', 'Windows x64 预编译发布包': 'Windows x64 release',
  '解压 ': 'Extract the ',
  '（dist-windows-bundle.zip）。包内含下载引擎，无需安装 Go。在浏览器的扩展管理页启用开发者模式，加载包内的 extension 文件夹。':
    ' (dist-windows-bundle.zip). The engine is included. Enable developer mode on the extensions page and load the extension folder.',
  '在解压目录运行下方的 Windows 命令，或双击 install-host.bat 后粘贴扩展 ID。':
    'Run the Windows command below in the extracted folder, or double-click install-host.bat and paste the extension ID.',
  '在仓库根目录运行 npm run build:engine，编译当前平台的下载引擎。': 'Run npm run build:engine in the repository root.',
  '在仓库根目录运行下方的 install-host.sh 命令，使用当前扩展 ID 注册引擎。':
    'Run the install-host.sh command below in the repository root to register this extension ID.',
  '注册完成后，点击下方按钮重新检测连接。': 'After registration, check the connection again.',
  '扩展 ID': 'Extension ID', '请在浏览器的扩展管理页查看扩展 ID，并替换命令里的 <扩展ID>。':
    'Replace <extension-id> with the ID on the extensions page.',
  '复制': 'Copy', '已复制命令。': 'Command copied.', '无法访问剪贴板，已选中上方命令，请手动复制。':
    'Clipboard unavailable. Copy the selected command manually.',
  '重新检测连接': 'Check again', '下载引擎已连接': 'Engine connected', '下载引擎未连接': 'Engine disconnected',
  '正在检测下载引擎…': 'Checking engine…', '扩展已更新或重载，请刷新当前页面后再试。': 'Extension updated. Refresh this page.',
  '引擎版本与扩展不匹配，请升级到配套版本。': 'Engine version mismatch. Upgrade to the matching release.',
  '功能': 'Capabilities', '尚未注册本地下载引擎（请运行注册脚本写入当前扩展 ID）。': 'Run the registration script with the current extension ID.',
  '当前扩展 ID 未授权访问本地下载引擎（请用下方扩展 ID 重新运行注册脚本）。': 'Run the registration script again with the extension ID below.',
  '已找到注册清单，但无法启动本地下载引擎（macOS 请重新运行 install-host.sh；Windows 请确认 linkswift-host.exe 未被拦截或移动）。':
    'Cannot start the engine. On macOS rerun install-host.sh. On Windows check linkswift-host.exe.',
  '连接本地下载引擎超时，请稍后重试或检查引擎进程。': 'Engine connection timed out. Check the process and retry.',
  '未连接本地下载引擎，请检查安装注册状态或重载扩展后重试。': 'Check engine registration or reload the extension.',
  '正在加载设置…': 'Loading settings…', '未收到设置。': 'No settings received.', '无法加载设置。': 'Cannot load settings. ',
  '下载方式': 'Download routing', '下载模式': 'Download mode', '自动': 'Automatic', 'Go 下载引擎': 'Go download engine',
  '浏览器': 'Browser', '自动模式的外部下载器': 'External downloader in automatic mode', '不使用外部下载器': 'None',
  '自动模式优先使用已配置的外部下载器。未配置时使用已连接的 Go 引擎，或复制直链。含访问令牌的直链需先确认。':
    'Automatic mode uses the configured downloader first, then the connected Go engine or direct links. Links containing tokens require confirmation.',
  '默认下载目录': 'Default download folder', '留空使用宿主默认目录': 'Leave blank for the engine default',
  '选择目录': 'Choose folder', '最近使用的目录': 'Recent folders', '等待选择目录…': 'Waiting for folder…',
  '请安装并注册 linkswift-host 以打开系统目录选择器，或手动输入绝对路径。': 'Install and register linkswift-host or enter an absolute path.',
  '无法打开系统目录选择器。请安装并注册 linkswift-host（org.linkswift.engine），或手动输入绝对路径。':
    'Cannot open folder picker. Install and register linkswift-host or enter an absolute path.',
  '外部下载器 RPC': 'External downloader RPC', 'RPC 下载器': 'RPC downloader', '本地 RPC 接口地址': 'RPC endpoint',
  '支持远程或局域网 HTTP / HTTPS 地址。': 'Remote and LAN HTTP / HTTPS endpoints are supported.',
  '下载保存目录': 'Download folder', '比特彗星用户名': 'BitComet username', '导出器密钥': 'RPC secret',
  'IDM 本地 RPC 忽略目录覆盖，使用 IDM 的默认保存设置。': 'IDM uses its own default download folder.',
  'Motrix 默认监听 16800 端口，RPC 密钥可在 Motrix 设置中查看；测试连接或推送前请先启动 Motrix。':
    'Motrix listens on port 16800 by default. Find the RPC secret in Motrix settings and start Motrix before testing or sending files.',
  '测试连接': 'Test connection', '检测中…': 'Testing…', '已连接': 'Connected', '未连接': 'Disconnected',
  '请输入有效的本地 RPC 接口地址。': 'Enter a valid local RPC endpoint.', '请输入有效的 RPC 接口地址。': 'Enter a valid RPC endpoint.',
  '请授予本地回环地址（127.0.0.1）访问权限。': 'Grant access to 127.0.0.1.',
  '该连接需要授予本地回环地址（127.0.0.1）访问权限。': 'This connection requires access to 127.0.0.1.',
  '请先在扩展设置中授予该 RPC 地址访问权限。': 'Grant access to the RPC endpoint in settings.',
  '连接地址已更改，已清除未保存的密钥。请核对地址后重新输入。':
    'The endpoint changed. Your unsaved secret was cleared. Check the endpoint and re-enter the secret.',
  '连接地址已更改，请核对地址后重新输入密钥。': 'The endpoint changed. Check it and re-enter the secret.',
  '本地持久化保存 RPC 密钥': 'Remember RPC secrets locally',
  '开启时密钥保存在此浏览器的本地扩展存储中。关闭时只保存在当前浏览器会话，并清除本地副本。':
    'Store secrets in this browser. Turning this off removes local copies and keeps secrets only for this session.',
  '命令行导出': 'Command line', '终端类型': 'Shell', '生成命令': 'Command', '高级与调试': 'Advanced and debugging',
  '导出请求头与凭据': 'Export headers and credentials', '仅发送网盘要求的请求头': 'Only required headers',
  '转发全部源请求头与作用域 Cookie': 'Forward all source headers and scoped cookies', '关闭自动转发': 'Disable forwarding',
  '启用本地回环调试通道': 'Enable loopback debugging', '调试服务地址': 'Debug endpoint', '调试会话密钥': 'Debug session token',
  '自定义百度网盘 Client ID（可选）': 'Baidu Client ID (optional)', '留空使用内置默认值': 'Leave blank for the built-in default',
  '保存设置': 'Save settings', '未保存更改': 'Unsaved changes', '正在保存…': 'Saving…', '设置已保存。': 'Settings saved.',
  '无法保存设置。': 'Could not save settings.', '请输入有效的绝对下载目录。': 'Enter an absolute download path.',
  '请输入有效的 IDM Client ID（仅限字母、数字、下划线和连字符）。': 'Use only letters, numbers, underscores and hyphens in the IDM Client ID.',
  '连接密钥无效。': 'Invalid secret.', '设置格式或字段值无效。': 'Invalid settings.',
  '引擎性能与网络': 'Performance and network', '下载限速（MB/s，0 为不限速）': 'Bandwidth limit (MB/s, 0 for unlimited)',
  '下载限速无效。': 'Invalid bandwidth limit.', '并发预设': 'Concurrency preset', '保守': 'Conservative', '均衡': 'Balanced',
  '激进': 'Aggressive', '代理模式': 'Proxy mode', '直连': 'Direct', '系统代理': 'System', '自定义': 'Custom',
  '代理地址': 'Proxy URL', '请输入有效的 HTTP、HTTPS 或 SOCKS5 代理地址。': 'Enter a valid HTTP, HTTPS or SOCKS5 proxy URL.',
  '文件与路由': 'Files and routing', '同名文件处理': 'File conflicts', '重命名': 'Rename', '跳过': 'Skip', '覆盖': 'Overwrite',
  '子目录归档模板': 'Subfolder template', '无': 'None', '网盘': 'Provider', '日期': 'Date', '网盘 / 日期': 'Provider / date',
  '外部下载器失败时自动切换到引擎': 'Fall back to the engine if the external downloader fails',
  '按网盘指定下载方式': 'Per-provider routes', '跟随默认设置': 'Use default',
  '通知与语言': 'Notifications and language', '下载完成时通知': 'Notify on completion', '下载失败时通知': 'Notify on error',
  '未获通知权限，已关闭此项。': 'Notification permission denied. This option is off.', '语言': 'Language',
  '诊断与配置备份': 'Diagnostics and backup', '导出脱敏诊断包': 'Export redacted diagnostics',
  '包含密钥（明文）': 'Include secrets in plain text', '导出配置': 'Export settings', '导入配置': 'Import settings',
  '无法导入，请检查设置文件。': 'Could not import. Check the settings file.', '配置已导入。': 'Settings imported.',
  '桌面通知': 'Desktop notifications', '授予缺少的权限': 'Grant missing permissions',
  '导入的配置缺少以下权限，相关功能暂不可用。': 'Imported settings need the following permissions. Affected features are unavailable.',
  '仍缺少以下权限，相关功能暂不可用。': 'The following permissions are still missing. Affected features are unavailable.',
  '所需权限已全部授予。': 'All required permissions have been granted.',
  '导出失败。': 'Export failed.', '已开始下载。': 'Download started.',
  '关闭提示': 'Dismiss', '下载链接': 'Download links', '打开设置': 'Open settings', '全选': 'Select all',
  '反选': 'Invert selection', '全部': 'All', '批量下载': 'Batch download', '获取直链进度': 'Link progress',
  '暂停解析': 'Pause', '继续解析': 'Resume', '停止解析': 'Stop', '已解析': 'Resolved', '正在列出文件夹…': 'Listing folders…',
  '已选': 'Selected', '待清理副本': 'Pending copies', '此分享页没有待清理的转存副本。': 'No copies to clean up.',
  '未收到后续文件。': 'No further files received.', '后续文件解析失败，请点击继续解析重试。': 'Could not resolve more files. Click Resume to retry.',
  '前往授权': 'Authorize', '重新解析': 'Resolve again', '请在新标签页完成登录或授权，然后重新解析所选文件。':
    'Sign in or authorize in the new tab, then resolve the selected files again.',
  '无法打开 LinkSwift 设置。': 'Cannot open LinkSwift settings.', 'LinkSwift 无法完成该操作。': 'LinkSwift could not complete the action.',
  '用浏览器下载所选文件': 'Download selected files in browser', '复制直链': 'Copy links', '批量复制直链': 'Copy selected links',
  '全部推送至': 'Send all to', '全部转存并取链': 'Save all to drive and get links', '清理全部临时转存': 'Remove all temporary copies',
  '选择': 'Select', '重新获取直链': 'Refresh link', '转存并取链': 'Save and get link', '清理临时转存': 'Remove temporary copy',
  '需下载请求头': 'Requires request headers', '正在解析选中文件…': 'Resolving selected files…',
  'LinkSwift 无法解析所选文件。': 'Could not resolve selected files.', '暂无可下载文件。': 'No files to download.',
  '转存并下载': 'Save and download', '确认复制命令': 'Confirm copy', '复制命令': 'Copy command',
  '命令包含 Cookie 或访问令牌，可能留在剪贴板和终端历史中。请勿分享。':
    'This command contains cookies or access tokens. It may remain in clipboard and terminal history. Do not share it.',
  '未收到下载命令。': 'No command received.', '无法写入剪贴板，请手动复制下载命令。': 'Clipboard unavailable. Copy the command manually.',
  '下载命令': 'Download command', '确认复制直链': 'Confirm copy', '复制所选直链': 'Copy selected links',
  '直链包含访问令牌，复制后可能留在剪贴板历史中。请勿分享。': 'These links contain access tokens that may remain in clipboard history. Do not share them.',
  '直链地址无效。': 'Invalid link.', '已自动复制下载链接': 'Links copied automatically', '已复制下载链接': 'Links copied',
  '仍尝试浏览器下载': 'Try browser download anyway', '正在处理下载…': 'Preparing download…',
  'LinkSwift 无法启动下载。': 'Could not start download.', '未收到下载结果。': 'No download result received.',
  '已加入下载队列': 'Queued', '已交给浏览器下载': 'Sent to browser', '已推送至': 'Sent to',
  '重复任务，已在下载队列中': 'Already queued', '确认重复下载': 'Download duplicates',
  '正在转存并获取直链…': 'Saving to drive and retrieving links…', '未能解析转存文件。': 'Could not resolve saved file.',
  '已转存并获取直链。': 'Saved to drive and retrieved links.', '正在清理临时转存…': 'Removing temporary copies…',
  '无法清理临时转存。': 'Could not remove temporary copies.', '转存副本已移至回收站。': 'Copies moved to trash.',
  '授权完成，请重新解析所选文件。': 'Authorized. Resolve selected files again.', '授权校验失败，请重试。': 'Authorization failed. Retry.',
  '扩展已更新或重新加载，请刷新当前网盘页面后再试。': 'Extension updated. Refresh the drive page and retry.',
  '需要登录或重新授权': 'Sign in or authorize again', '暂不支持直接下载文件夹': 'Direct folder download is unsupported',
  '选中项无效': 'Invalid selection', '未找到文件或链接已失效': 'File missing or link expired',
  '网盘接口返回异常': 'Unexpected provider response', '已达网盘配额或频率限制': 'Provider quota or rate limit reached',
  '此分享需先转存才能获取直链': 'Save this share to your drive first', '暂不支持刷新该直链': 'Cannot refresh this link',
  '暂不支持该分享页模式': 'Unsupported share type', '导出批量脚本': 'Export batch script',
  '脚本包含 Cookie 或访问令牌，可能留在剪贴板和终端历史中。请勿分享。':
    'This script contains cookies or access tokens. It may remain in clipboard and terminal history. Do not share it.',
  '确认复制脚本': 'Confirm copy', '已复制批量脚本。': 'Batch script copied.', '批量脚本': 'Batch script',
  '无法写入剪贴板，请手动复制脚本。': 'Clipboard unavailable. Copy the script manually.',
  '未收到批量脚本。': 'No script received.', '没有匹配的文件': 'No matching files',
  '无法确认外部下载器是否已接收任务。请先检查下载器队列，确认任务不存在后再重试。':
    'The downloader may have accepted the task. Check its queue and retry only if the task is missing.',
  '请先检查外部下载器队列，避免重复下载。': 'Check the external downloader queue first to avoid duplicate downloads.',
  '已确认任务不存在，重试': 'Task confirmed missing. Retry',
  '导出失败：导出器配置无效。': 'Export failed. Invalid configuration.',
  '导出失败：连接超时。': 'Export timed out.', '导出失败：无法连接到本地导出器。': 'Cannot connect to downloader.',
  '导出失败：导出器返回异常状态码。': 'Downloader returned an unexpected status.',
  '导出失败：导出器响应格式无效。': 'Invalid downloader response.', '导出失败：请求被导出器拒绝。': 'Downloader rejected the request.',
  'ABDM 返回 pong': 'ABDM returned pong', 'IDM 本地接口可达': 'IDM endpoint reachable', 'BitComet Web UI 可达': 'BitComet Web UI reachable',
  '下载地址无效，请重新解析文件。': 'Invalid download link. Resolve again.',
  '文件名或相对目录无效，无法用浏览器下载。': 'Invalid browser download name or path.',
  '文件依赖自定义请求头或隔离的 Cookie，浏览器下载可能失败。': 'Browser download may fail because custom headers or isolated cookies are required.',
  '下载地址或请求头已更改，请重新解析文件。': 'Link or headers changed. Resolve again.',
  '无法刷新直链，请重新解析文件。': 'Cannot refresh link. Resolve again.',
  '浏览器未能启动下载。': 'Browser could not start the download.', '无法连接下载引擎，请检查扩展设置。': 'Cannot connect to engine. Check settings.',
  '扩展无法保存任务，请检查浏览器存储空间后重试。': 'Check browser storage and retry.',
  '下载引擎无法接收该任务，请检查文件名、保存目录或下载队列。': 'Engine rejected the job. Check file name, folder and queue.',
  '相同文件已在此目录的下载队列中。': 'File already queued in this folder.',
  '无法打开百度网盘授权页面。': 'Cannot open Baidu authorization.', '解析已停止，请重新选择文件。': 'Resolution stopped. Select files again.',
  '本批解析暂时失败，请重试当前批次。': 'Could not resolve batch. Retry this batch.',
  '一次最多选择 256 项，请分批选择。': 'Select up to 256 items at a time.', '请至少选择一个文件。': 'Select at least one file.',
  '页面或选区已更改，请使用最新解析结果。': 'Page or selection changed. Use the latest results.',
  '文件引用无效。': 'Invalid file reference.', '下载目标或设置已更改，请确认新目标后重试。': 'Target or settings changed. Confirm the new target and retry.',
  '请重新解析文件后再试。': 'Resolve files again and retry.', '无法将转存副本移至回收站，请确认已登录后重试。': 'Cannot trash copies. Sign in and retry.',
  'LinkSwift 无法完成该请求。': 'LinkSwift could not complete this request.',
};

export function createI18n() {
  let locale: Settings['locale'] = 'zh-CN';
  const t = (key: string) => locale === 'en' && Object.hasOwn(english, key) ? english[key] : key;
  // Only explicitly registered UI labels change. Never translate user data, paths or secrets.
  const bindings = new WeakMap<Node, () => void>();
  function bind(node: Node, render: () => void) {
    bindings.set(node, render);
    render();
  }
  function label(node: Node, key: string) {
    bind(node, () => { node.textContent = t(key); });
  }
  function setLocale(next: Settings['locale'], root: HTMLElement) {
    root.lang = next;
    if (locale === next) return false;
    locale = next;
    const walker = root.ownerDocument.createTreeWalker(root);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) bindings.get(node)?.();
    return true;
  }
  return { t, bind, label, setLocale, get en() { return locale === 'en'; } };
}

export const ui = createI18n();
