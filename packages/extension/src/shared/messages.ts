import { isProvider, isSnapshot, isUUID } from '@linkswift/protocol';
import type { Provider, Snapshot, Chunk, EngineInfo, EngineConfig, JobPriority } from '@linkswift/protocol';
import type { BatchFormat } from '../exports';
import type { AdapterCode, RequiredHeader, Selection, TempSaved } from '../adapters';
import type { DirectoryTarget, DownloadMode, RpcExporter, RpcProfile, SecretUpdate, Settings, SettingsPatch } from '../worker/settings';

export const WORKER_API_VERSION = 2;

export type SelectionError = { index: number; field: 'id' | 'name' };

export type PublicRow = {
  id: string;
  name: string;
  size?: Selection['size'];
  sha256?: Selection['sha256'];
  expectedHash?: Selection['expectedHash'];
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
  allocatedName?: string;
  missing?: boolean;
  cancelRequested?: boolean;
  finalPath?: string;
  snapshot: (Snapshot & { finalPath?: string }) | null;
  saveDir?: string;
  relativePath?: string;
  problem?: 'offline' | 'source' | 'engine' | 'storage' | 'cancelStorage';
};

export type QueueChanges = { restoreError?: string; reset?: true; jobs: PublicJob[]; removed: string[] };
export type QueueUpdate = QueueChanges & { workerApiVersion: number; deliveryId: number };

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isJobSnapshot(value: unknown, id: string) {
  if (value === null) return true;
  if (!record(value) || value.jobId !== id) return false;
  if (!('finalPath' in value)) return isSnapshot(value);
  // Older UI snapshots may include a path outside the engine protocol.
  const { finalPath, ...snapshot } = value;
  return typeof finalPath === 'string' && isSnapshot(snapshot);
}

function isPublicJob(value: unknown): value is PublicJob {
  return record(value) && isUUID(value.id) && isProvider(value.provider)
    && typeof value.name === 'string' && value.name.length > 0
    && isJobSnapshot(value.snapshot, value.id)
    && ['allocatedName', 'finalPath', 'saveDir', 'relativePath'].every(key =>
      value[key] === undefined || typeof value[key] === 'string')
    && (value.missing === undefined || typeof value.missing === 'boolean')
    && (value.cancelRequested === undefined || typeof value.cancelRequested === 'boolean')
    && (value.problem === undefined || value.problem === 'offline' || value.problem === 'source'
      || value.problem === 'engine' || value.problem === 'storage' || value.problem === 'cancelStorage');
}

export function isQueueChanges(value: unknown): value is QueueChanges {
  if (!record(value) || !Array.isArray(value.jobs) || !Array.isArray(value.removed)
      || (value.workerApiVersion !== undefined && value.workerApiVersion !== WORKER_API_VERSION)
      || (value.reset !== undefined && value.reset !== true)
      || (value.restoreError !== undefined && typeof value.restoreError !== 'string')) return false;
  for (const job of value.jobs) if (!isPublicJob(job)) return false;
  for (const id of value.removed) if (!isUUID(id)) return false;
  return true;
}

type PickDirectory = { type: 'pick_directory'; initialDir?: string };
export type DownloadPlan = {
  version?: string;
  mode: DownloadMode;
  target: 'engine' | 'browser' | 'copy' | RpcExporter;
};
export type DownloadOutcome = {
  plan: DownloadPlan;
  duplicateRowIds?: string[];
  failed: { id: string; error: string; ambiguous?: true }[];
  links?: DirectLinks;
};
export type DirectLinks = { requiresHeaders: boolean } & (
  | { sensitive: true; copy?: never }
  | { sensitive?: false; copy: string }
);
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
  engineInfo?: EngineInfo;
  versionMismatch?: boolean;
  hostName: string;
  extensionId: string;
  reason?: EngineDisconnectReason;
  error?: string;
};

export type BatchProgress = {
  id: string; total: number; offset: number; delay: number;
  listingDone?: boolean; totalKnown?: boolean;
};

export type PageMessage =
  | { type: 'resolve'; files: Selection[] }
  | { type: 'resolve.next'; id: string; offset: number }
  | { type: 'resolve.stop'; id: string }
  | { type: 'download'; rowIds: string[]; planVersion?: string; forceBrowserDownload?: boolean; allowDuplicate?: boolean; selectionId?: string }
  | { type: 'copy_direct'; rowIds: string[]; confirmed?: true }
  | { type: 'cli.batchExport'; rowIds: string[]; previousRowIds?: string[]; format: BatchFormat; confirmed?: true }
  | { type: 'copy_cli'; rowId: string; confirmed?: true }
  | { type: 'saveShareToDrive' | 'cleanup_temp_save'; rowId: string }
  | { type: 'oauth.begin' | 'oauth.complete' | 'open_settings' | 'pending_cleanup' };

export type UIMessage = { clientApiVersion?: number } & (
  | { type: 'queue' | 'settings' }
  | EngineProbe
  | { type: 'engine.status' | 'engine.info' | 'engine.getConfig' | 'diagnostics.export' }
  | { type: 'engine.setSpeedLimit'; maxBytesPerSec: number }
  | { type: 'job.reveal'; jobId: string }
  | { type: 'job.setPriority'; jobId: string; priority: JobPriority }
  | { type: 'queue.pauseAll' | 'queue.resumeAll' | 'queue.clearHistory' }
  | { type: 'settings.export'; includeSecrets?: boolean }
  | { type: 'settings.import'; data: unknown }
  | { type: 'control'; action: 'pause' | 'resume' | 'cancel' | 'resubmit' | 'remove'; jobId: string }
  | { type: 'chunks'; jobId: string; from: number }
  | (PickDirectory & { persistTarget?: DirectoryTarget })
  | { type: 'rpc.test'; target: RpcExporter; draft?: Pick<RpcProfile, 'endpoint' | 'username'> & { secret?: string; origin?: string } }
  | { type: 'settings.update'; patch: SettingsPatch; secret?: SecretUpdate; secrets?: SecretUpdate[] }
);

export function isReadOnlyRequest(type: unknown) {
  return type === 'settings' || type === 'queue' || type === 'chunks'
    || type === 'engine.probe' || type === 'engine.status' || type === 'engine.info' || type === 'engine.getConfig'
    || type === 'settings.export' || type === 'diagnostics.export' || type === 'rpc.test';
}

export function apiMismatchReply(): ReplyData {
  return { ok: false, reason: 'api_version_mismatch', retryable: false, error: '扩展界面与后台服务版本不匹配，无法执行此操作。' };
}

export type ReplyData = { workerApiVersion?: number } & ({
  ok: false;
  error: string;
  downloadPlan?: DownloadPlan;
  restoreError?: string;
  retryable?: boolean;
  failed?: DownloadOutcome['failed'];
  linkRowIds?: string[];
  needsConfirmation?: true;
  reason?: 'custom_credentials' | 'api_version_mismatch';
  affectedProviders?: readonly Provider[];
  links?: DirectLinks;
} | {
  ok: true;
  selectionCount?: number;
  selectionErrors?: SelectionError[];
  rows?: PublicRow[];
  progress?: BatchProgress;
  jobs?: PublicJob[];
  settings?: Settings;
  downloadPlan?: DownloadPlan;
  download?: DownloadOutcome;
  directory?: { path: string; cancelled: false } | { path: null; cancelled: true };
  connection?: string;
  engine?: EngineStatus;
  config?: EngineConfig;
  json?: string;
  affected?: number;
  cleared?: number;
  chunks?: Chunk[];
  next?: number | null;
  copy?: string;
  sensitive?: true;
  links?: DirectLinks;
});
