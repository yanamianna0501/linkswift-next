type Visit = (node: Element, signal: AbortSignal) => unknown | Promise<unknown>;
type Options = { onError?: () => void; attributeFilter?: string[] };

export function watchOnce(root: Document | Element, selector: string, visit: Visit, options: Options = {}): () => void {
  const controller = new AbortController();
  const { signal } = controller;
  const view = (root.ownerDocument ?? root as Document).defaultView;
  const Observer = view?.MutationObserver ?? MutationObserver;
  const relational = selector.includes(':has(');
  const seen = new WeakSet<Element>();
  const changed = new Set<Element>();
  let pending = false;
  let frame: number | undefined;
  const observer = new Observer((records) => {
    if (pending) return; // A declined visit rechecks the current tree.
    for (const record of records) {
      if (record.type === 'attributes') changed.add(record.target as Element);
      for (const node of record.addedNodes) if (node.nodeType === 1) changed.add(node as Element);
    }
    if (!changed.size || frame !== undefined) return;
    if (view?.requestAnimationFrame) frame = view.requestAnimationFrame(scanChanges);
    else {
      frame = 0;
      queueMicrotask(scanChanges);
    }
  });

  function stop() {
    controller.abort();
    observer.disconnect();
    if (frame !== undefined) view?.cancelAnimationFrame?.(frame);
    changed.clear();
  }

  function tryVisit(element: Element | null) {
    if (!element || element === root || seen.has(element) || !root.contains(element)) return false;
    seen.add(element);
    pending = true;
    void Promise.resolve().then(() => {
      if (!signal.aborted && root.contains(element)) return visit(element, signal);
    }).then((result) => {
      if (result === true) stop();
    }).catch(() => {
      if (!signal.aborted) options.onError?.();
    }).finally(() => {
      pending = false;
      if (signal.aborted) return;
      for (const next of root.querySelectorAll(selector)) if (tryVisit(next)) break;
    });
    return true;
  }

  function scanChanges() {
    frame = undefined;
    if (signal.aborted) return;
    const ancestors = new Set<Element>();
    for (const node of changed) {
      if (!root.contains(node)) continue;
      if (node.matches(selector) && tryVisit(node)) break;
      if (node.firstElementChild && tryVisit(node.querySelector(selector))) break;
      // A descendant can complete a :has() on an existing toolbar container.
      if (relational) {
        for (let parent = node.parentElement; parent && parent !== root && !ancestors.has(parent); parent = parent.parentElement) {
          ancestors.add(parent);
        }
      }
    }
    changed.clear();
    if (!pending) for (const parent of ancestors) if (parent.matches(selector) && tryVisit(parent)) break;
  }

  observer.observe(root, { childList: true, subtree: true, attributeFilter: options.attributeFilter });
  tryVisit(root.querySelector(selector));
  return stop;
}
