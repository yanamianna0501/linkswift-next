import { Semaphore } from './semaphore';

const commits = new Semaphore(1);

export function removeSession(keys: string | string[]) {
  return commits.run(() => chrome.storage.session.remove(keys));
}

type Binding = {
  discardAfter?: number; offset?: number; cleanupOnly?: boolean;
  result?: { file?: { tempSaved?: unknown } };
};

// A descriptor is disposable only while its parent is expired or has advanced.
function disposable(data: Record<string, unknown>, key: string) {
  const parent = key.includes('.batch.') ? key.replace(/\.\d+$/, '') : key;
  const entry = data[parent] as Binding | undefined;
  if (entry?.cleanupOnly || entry?.result?.file?.tempSaved) return false;
  return !entry || (entry.discardAfter !== undefined && entry.discardAfter <= Date.now()) ||
    (parent !== key && Number(key.slice(parent.length + 1)) < (entry.offset ?? 0));
}

export function writeSession(values: Record<string, unknown>, valid?: () => boolean) {
  return commits.run(async () => {
    const area = chrome.storage.session;
    if (valid && !valid()) throw new Error('Stale session binding');
    try {
      await area.set(values);
    } catch (error) {
      if (!/quota|capacity|storage space/i.test(String(error))) throw error;
      const data = await area.get(null);
      const stale = Object.keys(data).filter((key) =>
        key.startsWith('linkswift.row.') && !(key in values) && disposable(data, key));
      if (stale.length) {
        const current = await area.get(null);
        const confirmed = stale.filter((key) => disposable(current, key) &&
          JSON.stringify(current[key]) === JSON.stringify(data[key]));
        if (confirmed.length) await area.remove(confirmed);
      }
      if (valid && !valid()) throw new Error('Stale session binding', { cause: error });
      await area.set(values);
    }
  });
}
