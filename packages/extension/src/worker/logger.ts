import { isProvider } from '@linkswift/protocol';
import type { Provider } from '@linkswift/protocol';

const events = ['worker_error', 'host_disconnect', 'invalid_ipc', 'provider_error', 'export_error'] as const;
type LogEvent = typeof events[number];

export function createLogger(write: (entry: Record<string, unknown>) => void) {
  return (event: LogEvent, metadata: { provider?: Provider; count?: number; status?: number } = {}) => {
    if (!events.includes(event)) return;
    const { provider, count, status } = metadata;
    write({
      event,
      ...(isProvider(provider) ? { provider } : {}),
      ...(Number.isSafeInteger(count) && Number(count) >= 0 ? { count } : {}),
      ...(Number.isInteger(status) && Number(status) >= 100 && Number(status) <= 599 ? { status } : {}),
    });
  };
}
