const script = `
(() => {
  const documentState = document.documentElement.dataset;
  const session = documentState.tabletSession;
  if (!session) {
    const clear = () => { for (const form of document.forms) form.reset(); };
    addEventListener('pagehide', clear);
    addEventListener('pageshow', event => { if (event.persisted) clear(); });
    return;
  }
  const root = document.body;
  const signIn = '/auth/tablet';
  let idleTimer, activityTimer, lastActivity = 0, ended = false, check = 0;
  const hide = () => { delete documentState.tabletActive; };
  function locked() {
    if (ended) return;
    ended = true;
    clearTimeout(idleTimer);
    clearTimeout(activityTimer);
    hide();
    root.replaceChildren();
    document.title = 'Shared tablet sign-in';
    const form = document.createElement('form');
    form.method = 'post';
    form.action = signIn + '/signout';
    const input = document.createElement('input');
    input.type = 'hidden';
    input.name = 'session';
    input.value = session;
    form.append(input);
    root.append(form);
    form.submit();
  }
  async function verify(method = 'GET') {
    if (ended) return;
    const attempt = ++check;
    try {
      const response = await fetch(signIn + '/session', {
        method, credentials: 'same-origin', cache: 'no-store', keepalive: method === 'POST',
        headers: { 'x-beam-tablet-session': session },
      });
      if (!response.ok) { locked(); return; }
      const { remainingMs } = await response.json();
      if (ended || attempt !== check) return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        hide();
        verify();
      }, remainingMs);
      if (!document.hidden) documentState.tabletActive = '';
    } catch { locked(); }
  }

  function active(event) {
    if (!event.isTrusted || ended || document.hidden) return;
    if (activityTimer !== undefined) return;
    const delay = Math.max(0, lastActivity + 5000 - Date.now());
    activityTimer = setTimeout(() => {
      activityTimer = undefined;
      if (document.hidden || ended) return;
      lastActivity = Date.now();
      verify('POST');
    }, delay);
  }
  for (const type of ['pointerdown', 'keydown', 'wheel']) addEventListener(type, active, { passive: true });
  addEventListener('pagehide', hide);
  addEventListener('pageshow', () => { hide(); verify(); });
  document.addEventListener('visibilitychange', () => {
    hide();
    if (!document.hidden) verify();
  });
})();
`

export const tabletClientResponse = () => new Response(script, { headers: {
  'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
} })
