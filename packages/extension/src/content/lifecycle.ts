import { detectRoute } from '../shared/routes';
import type { Profile, Route } from '../shared/routes';
import { watchOnce } from './observer';

export function observeRoutes(
  view: Window,
  mount: (anchor: Element, route: Route) => () => void,
  profile?: Profile,
): () => void {
  let href: string | undefined;
  let stopMount: (() => void) | undefined;
  let unmount: (() => void) | undefined;
  let mountedAt: Element | undefined;
  let mountedHost: Element | null = null;
  const CheckObserver = view.document.defaultView?.MutationObserver ?? MutationObserver;
  const observer = new CheckObserver(check);

  function disposeRoute() {
    observer.disconnect();
    stopMount?.();
    unmount?.();
    stopMount = unmount = undefined;
    mountedAt = undefined;
    mountedHost = null;
  }

  function isMountedConnected() {
    if (!mountedAt) return true;
    if (!mountedAt.isConnected) return false;
    return mountedHost ? mountedHost.isConnected : true;
  }

  function check() {
    if (view.location.href === href && isMountedConnected()) return;
    disposeRoute();
    href = view.location.href;
    const route = detectRoute(href, profile);
    if (!route) return;
    // Live routes use class selectors (including prefix/substring matches)
    // and Guangya also requires #root and #app.
    const attributeFilter = route.mount.includes('[data-linkswift-mount]') ? ['data-linkswift-mount']
      : route.mount.includes('#') ? ['class', 'id'] : ['class'];
    stopMount = watchOnce(view.document, route.mount, (anchor) => {
      if (mountedAt?.isConnected && (!mountedHost || mountedHost.isConnected)) return;
      unmount?.();
      mountedAt = anchor;
      unmount = mount(anchor, route);
      mountedHost = anchor.querySelector('linkswift-toolbar');
      // Observe only the containing chain, so unrelated subtrees are silent.
      for (let node: Node | null = anchor; node; node = node.parentNode) {
        observer.observe(node, { childList: true });
      }
      return true;
    }, { attributeFilter });
  }

  const navigation = view.navigation;
  navigation?.addEventListener('navigatesuccess', check);
  view.addEventListener('popstate', check);
  view.addEventListener('hashchange', check);
  const timer = view.setInterval(check, 250);
  check();
  return () => {
    disposeRoute();
    navigation?.removeEventListener('navigatesuccess', check);
    view.removeEventListener('popstate', check);
    view.removeEventListener('hashchange', check);
    view.clearInterval(timer);
  };
}
