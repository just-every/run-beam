const script = `
(() => {
  const documentState = document.documentElement.dataset;
  const session = documentState.tabletSession;
  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('beam-tablet-session') : null;
  if (!session) {
    const clear = () => { for (const form of document.forms) form.reset(); };
    addEventListener('pagehide', clear);
    addEventListener('pageshow', event => {
      if (event.persisted) clear();
      channel?.postMessage(null);
    });
    return;
  }
  const root = document.body;
  const signIn = '/auth/tablet';
  let idleTimer, lastActivity = -Infinity, ended = false, check = 0, announced = false;
  const hide = () => { delete documentState.tabletActive; };
  function locked() {
    if (ended) return;
    ended = true;
    clearTimeout(idleTimer);
    hide();
    root.replaceChildren();
    document.title = 'Shared tablet sign-in';
    location.replace(signIn);
  }
  async function verify(method = 'GET') {
    if (ended) return;
    const attempt = ++check;
    try {
      const response = await fetch(signIn + '/session', {
        method, credentials: 'same-origin', cache: 'no-store', keepalive: method === 'POST',
        headers: { 'x-beam-tablet-session': session },
      });
      if (attempt !== check || ended) return;
      if (!response.ok) { locked(); return; }
      const { remainingMs } = await response.json();
      if (ended || attempt !== check) return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        hide();
        verify();
      }, remainingMs);
      if (!document.hidden) documentState.tabletActive = '';
      if (!announced) {
        announced = true;
        channel?.postMessage(session);
      }
    } catch {
      if (attempt === check) locked();
    }
  }

  function active(event) {
    if (!event.isTrusted || ended || document.hidden) return;
    const time = Date.now();
    if (time < lastActivity + 5000) return;
    lastActivity = time;
    verify('POST');
  }
  function recheck() { hide(); verify(); }
  channel?.addEventListener('message', event => {
    if (event.data !== session) recheck();
  });
  for (const type of ['pointerdown', 'keydown', 'wheel']) addEventListener(type, active, { passive: true });
  addEventListener('pagehide', hide);
  addEventListener('pageshow', recheck);
  addEventListener('focus', recheck);
  document.addEventListener('visibilitychange', () => {
    hide();
    if (!document.hidden) verify();
  });
})();
`

export const tabletClientResponse = () => new Response(script, { headers: {
  'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
} })
