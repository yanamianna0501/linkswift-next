const restricted = new Set(['cookie', 'user-agent', 'sec-ch-ua', 'referer', 'origin']);

export function browserFetch(api: typeof chrome.declarativeNetRequest, extensionId: string, fetcher = fetch): typeof fetch {
  let sequence = 0;
  const tails = new Map<string, Promise<unknown>>();
  let initialized: Promise<void> | undefined;
  function clearRules() {
    initialized ??= api.getSessionRules().then((rules) =>
      api.updateSessionRules({ removeRuleIds: rules.map((rule) => rule.id) })).catch((error: unknown) => {
      initialized = undefined;
      throw error;
    });
    return initialized;
  }
  async function send(url: string, init: RequestInit) {
    const headers = new Headers(init.headers);
    const requestHeaders: chrome.declarativeNetRequest.ModifyHeaderInfo[] = [];
    for (const name of restricted) {
      const value = headers.get(name);
      if (value !== null) {
        headers.delete(name);
        requestHeaders.push({ header: name, operation: 'set', value });
      }
    }
    const options: RequestInit = {
      ...init, headers, credentials: init.credentials ?? 'omit', redirect: init.redirect ?? 'error',
      signal: init.signal ?? AbortSignal.timeout(20_000),
    };
    await clearRules();
    if (!requestHeaders.length) return fetcher(url, options);
    const id = ++sequence;
    const regexFilter = '^' + url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$';
    await api.updateSessionRules({
      addRules: [{
        id,
        priority: 1,
        condition: {
          regexFilter,
          isUrlFilterCaseSensitive: true,
          initiatorDomains: [extensionId],
          resourceTypes: ['xmlhttprequest'],
          tabIds: [-1],
        },
        action: { type: 'modifyHeaders', requestHeaders },
      }],
    });
    try {
      return await fetcher(url, options);
    } finally {
      await api.updateSessionRules({ removeRuleIds: [id] });
    }
  }
  return (input, init = {}) => {
    const url = input instanceof Request ? input.url : String(input);
    const previous = tails.get(url) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => send(url, init));
    tails.set(url, next);
    return next.finally(() => {
      if (tails.get(url) === next) tails.delete(url);
    });
  };
}
