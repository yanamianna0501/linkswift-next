import type { Provider, Snapshot, Chunk } from '@linkswift/protocol';
import type { AdapterCode, RequiredHeader, Selection, TempSaved } from '../adapters';
import type { DirectoryTarget, DownloadMode, RpcExporter, RpcProfile, SecretUpdate, Settings, SettingsPatch } from '../worker/settings';

export type PublicRow = {
  id: string;
  name: string;
  error?: AdapterCode;
  relativePath?: string;
  requiredHeaders?: RequiredHeader[];
  tempSaved?: TempSaved;
  cleanupOnly?: boolean;
};
export type PublicJob = {
  id: string;
  provider: Provider;
  name: string;
  snapshot: Snapshot | null;
  saveDir?: string;
  relativePath?: string;
  problem?: 'offline' | 'source' | 'engine';
};

type PickDirectory = { type: 'pick_directory'; initialDir?: string };
export type DownloadPlan = {
  version?: string;
  mode: DownloadMode;
  target: 'engine' | 'browser' | 'copy' | RpcExporter;
};
export type DownloadOutcome = {
  plan: DownloadPlan;
  failed: { id: string; error: string }[];
  links?: DirectLinks;
};
export type DirectLinks = {
  copy: string;
  requiresHeaders: boolean;
};
export type SettingsDirectoryUpdate = {
  type: 'settings.directory';
  target: DirectoryTarget;
  path: string;
  recentDirs: string[];
};

type EngineProbe = { type: 'engine.probe' };
export type EngineDisconnectReason = 'not_found' | 'forbidden' | 'exited' | 'timeout';
export type EngineStatus = {
  connected: boolean;
  hostName: string;
  extensionId: string;
  reason?: EngineDisconnectReason;
  error?: string;
};

export type PageMessage =
  | { type: 'resolve'; files: Selection[] }
  | { type: 'download'; rowIds: string[]; planVersion?: string; forceBrowserDownload?: boolean }
  | { type: 'copy_direct'; rowIds: string[] }
  | { type: 'copy_cli' | 'saveShareToDrive' | 'cleanup_temp_save'; rowId: string }
  | { type: 'oauth.begin' | 'oauth.complete' | 'open_settings' | 'pending_cleanup' };

export type UIMessage =
  | { type: 'queue' | 'settings' }
  | EngineProbe
  | { type: 'control'; action: 'pause' | 'resume' | 'cancel'; jobId: string }
  | { type: 'chunks'; jobId: string; from: number }
  | (PickDirectory & { persistTarget?: DirectoryTarget })
  | { type: 'rpc.test'; target: RpcExporter; draft?: Pick<RpcProfile, 'endpoint' | 'username'> & { secret?: string } }
  | { type: 'settings.update'; patch: SettingsPatch; secret?: SecretUpdate; secrets?: SecretUpdate[] };

export type ReplyData = ({
  ok: false;
  error: string;
  downloadPlan?: DownloadPlan;
  needsConfirmation?: true;
  reason?: 'custom_credentials';
  affectedProviders?: readonly Provider[];
  links?: DirectLinks;
}) | ({
  ok: true;
  rows?: PublicRow[];
  jobs?: PublicJob[];
  settings?: Settings;
  downloadPlan?: DownloadPlan;
  download?: DownloadOutcome;
  directory?: { path: string; cancelled: false } | { path: null; cancelled: true };
  connection?: string;
  engine?: EngineStatus;
  chunks?: Chunk[];
  next?: number | null;
  copy?: string;
  links?: DirectLinks;
});
