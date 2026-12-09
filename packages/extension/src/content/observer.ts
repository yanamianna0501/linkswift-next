type Visit = (node: Element, signal: AbortSignal) => unknown | Promise<unknown>;
type Options = { onError?: () => void; attributes?: boolean };

function watch(root: Document | Element, selector: string, visit: Visit, once: boolean, options: Options): () => void {
  const controller = new AbortController();
  const seen = new WeakSet<Element>();
  let pending = false;
  const observer = new MutationObserver(scan);
  function stop() {
    controller.abort();
    observer.disconnect();
  }
  function scan() {
    if (controller.signal.aborted) return;
    if (once && pending) return;
    for (const element of root.querySelectorAll(selector)) {
      if (seen.has(element)) continue;
      seen.add(element);
      if (once) pending = true;
      void Promise.resolve().then(() => {
        if (!controller.signal.aborted && root.contains(element)) return visit(element, controller.signal);
      }).then((result) => {
        if (once && result === true) stop();
      }).catch(() => {
        if (!controller.signal.aborted) options.onError?.();
      }).finally(() => {
        if (!once) return;
        pending = false;
        scan();
      });
      if (once) break;
    }
  }
  observer.observe(root, { childList: true, subtree: true, attributes: options.attributes ?? false });
  scan();
  return stop;
}

export function watchOnce(root: Document | Element, selector: string, visit: Visit, options: Options = {}): () => void {
  return watch(root, selector, visit, true, options);
}

export function watchPersistent(root: Document | Element, selector: string, visit: Visit, options: Options = {}): () => void {
  return watch(root, selector, visit, false, options);
}
