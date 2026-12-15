import { isProvider } from '@linkswift/protocol';
import type { Settings } from './settings';
import type { EngineStatus, PublicJob } from '../shared/messages';
import type { Provider } from '@linkswift/protocol';

const events = ['worker_error', 'host_disconnect', 'invalid_ipc', 'provider_error', 'export_error', 'failover', 'config_error'] as const;
type LogEvent = typeof events[number];

export function createLogger(write: (entry: Record<string, unknown>) => void) {
  const ring: Record<string, unknown>[] = [];
  let next = 0;
  const log = (event: LogEvent, metadata: { provider?: Provider; count?: number; status?: number } = {}) => {
    if (!events.includes(event)) return;
    const { provider, count, status } = metadata;
    const entry = {
      event,
      ...(isProvider(provider) ? { provider } : {}),
      ...(Number.isSafeInteger(count) && Number(count) >= 0 ? { count } : {}),
      ...(Number.isInteger(status) && Number(status) >= 100 && Number(status) <= 599 ? { status } : {}),
    };
    ring[next] = { at: Date.now(), ...entry };
    next = (next + 1) % 200;
    write(entry);
  };
  return Object.assign(log, { entries: () => structuredClone([...ring.slice(next), ...ring.slice(0, next)]) });
}

// Diagnostics deliberately exclude all free-form settings, filenames, paths and URLs.
export function diagnostics(extensionVersion: string, profile: string, status: EngineStatus | undefined,
  settings: Settings, jobs: PublicJob[], logs: Record<string, unknown>[]) {
  const info = status?.engineInfo;
  const queue: Record<string, number> = {};
  for (const job of jobs) {
    const key = job.snapshot?.phase ?? 'unknown';
    queue[key] = (queue[key] ?? 0) + 1;
  }
  const { downloadMode, externalDownloader, forwardCredentials, engine, conflictPolicy,
    subdirTemplate, autoFailoverToEngine, providerRoutes, notifications, locale, cli } = settings;
  const proxy = (url: string) => url === 'system' ? 'system' : url ? 'custom' : 'none';
  const platforms = ['windows', 'darwin', 'linux', 'freebsd', 'openbsd', 'netbsd', 'android'];
  const architectures = ['amd64', 'arm64', 'arm', '386', 'riscv64', 'loong64', 'x64', 'x86_64'];
  return JSON.stringify({
    extensionVersion, profile, connected: !!status?.connected, versionMismatch: !!status?.versionMismatch,
    engineInfo: info ? {
      engineVersion: /^v?\d+(?:\.\d+){1,3}$/.test(info.engineVersion) ? info.engineVersion : undefined,
      protocolVersion: info.protocolVersion,
      platform: platforms.includes(info.platform) ? info.platform : 'other',
      arch: architectures.includes(info.arch) ? info.arch : 'other',
      capabilityCount: info.capabilities.length, config: { ...info.config, proxyUrl: proxy(info.config.proxyUrl) },
    } : null,
    settings: {
      downloadMode, externalDownloader, forwardCredentials, conflictPolicy, subdirTemplate,
      autoFailoverToEngine, providerRoutes, notifications, locale, cli, debug: { enabled: settings.debug.enabled },
      engine: { maxBytesPerSec: engine.maxBytesPerSec, concurrencyPreset: engine.concurrencyPreset, proxyUrl: proxy(engine.proxyUrl) },
    },
    queue, logs,
  }, null, 2);
}
