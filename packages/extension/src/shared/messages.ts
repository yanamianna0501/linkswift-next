import type { Provider, Snapshot, Chunk } from '@linkswift/protocol';
import type { AdapterCode, RequiredHeader, Selection, TempSaved } from '../adapters';
import type { CredentialMode, DirectoryTarget, RpcExporter, RpcProfile, Settings, SettingsPatch } from '../worker/settings';

export type PublicRow = {
  id: string;
  name: string;
  error?: AdapterCode;
  hasMirrors?: boolean;
  relativePath?: string;
  requiredHeaders?: RequiredHeader[];
  tempSaved?: TempSaved;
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
export type ModalSettings = {
  engineDir: string;
  rpcDirs: Record<RpcExporter, string>;
  rpcTarget: RpcExporter;
  recentDirs: string[];
  forwardCredentials: CredentialMode;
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
  | { type: 'resolve'; files: Selection[]; saveShareToDrive?: boolean }
  | { type: 'submit' | 'copy_cli' | 'export'; rowId: string; batchSaveDir?: string }
  | { type: 'browser.download'; rowIds: string[]; forceBrowserDownload?: boolean }
  | { type: 'push'; rowId: string; target: RpcExporter; batchSaveDir?: string }
  | { type: 'copy_direct' | 'mirrors' | 'saveShareToDrive' | 'cleanup_temp_save'; rowId: string }
  | { type: 'rpc.test'; target: RpcExporter }
  | PickDirectory
  | EngineProbe
  | { type: 'oauth.begin' | 'oauth.complete' };

export type UIMessage =
  | { type: 'queue' | 'settings' }
  | EngineProbe
  | { type: 'control'; action: 'pause' | 'resume' | 'cancel'; jobId: string }
  | { type: 'chunks'; jobId: string; from: number }
  | (PickDirectory & { persistTarget?: DirectoryTarget })
  | { type: 'rpc.test'; target: RpcExporter; draft?: Pick<RpcProfile, 'endpoint' | 'username'> & { secret?: string } }
  | { type: 'settings.update'; patch: SettingsPatch; secret?: { key: string; value: string } };

export type ReplyData = ({
  ok: false;
  error: string;
  needsConfirmation?: true;
  reason?: 'custom_credentials';
  affectedProviders?: Provider[];
  engineOffline?: true;
}) | ({
  ok: true;
  rows?: PublicRow[];
  jobs?: PublicJob[];
  settings?: Settings;
  modalSettings?: ModalSettings;
  directory?: { path: string; cancelled: false } | { path: null; cancelled: true };
  connection?: string;
  engine?: EngineStatus;
  browserDownloads?: { failedRowIds: string[] };
  chunks?: Chunk[];
  next?: number | null;
  copy?: string;
  needsOAuth?: boolean;
});
