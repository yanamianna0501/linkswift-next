import { detectRoute } from '../shared/routes';
import type { Profile, Route } from '../shared/routes';
import { watchPersistent } from './observer';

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
    stopMount = watchPersistent(view.document, route.mount, (anchor) => {
      if (mountedAt?.isConnected && (!mountedHost || mountedHost.isConnected)) return;
      unmount?.();
      mountedAt = anchor;
      unmount = mount(anchor, route);
      mountedHost = anchor.querySelector('linkswift-toolbar');
    }, { attributes: true });
  }

  const navigation = view.navigation;
  navigation?.addEventListener('navigatesuccess', check);
  view.addEventListener('popstate', check);
  view.addEventListener('hashchange', check);
  observer.observe(view.document, { childList: true, subtree: true });
  const timer = view.setInterval(check, 250);
  check();
  return () => {
    disposeRoute();
    observer.disconnect();
    navigation?.removeEventListener('navigatesuccess', check);
    view.removeEventListener('popstate', check);
    view.removeEventListener('hashchange', check);
    view.clearInterval(timer);
  };
}
