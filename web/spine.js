/*! ba-spine 1.0.0 | source: brettadams0.github.io/public/spine/ | do not edit vendored copies */
// Carries a project's object from the homepage to its page and back, using cross-document view transitions.
// Also closes the return bar's Links menu on Esc. Pages work without this file.
(() => {
  const IDS = ['neuronet-arena', 'border-waits', 'mcp-surface', 'mazefinder', 'nba-plays', 'signal-lab', 'sports-iq'];
  const root = document.documentElement;

  addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const menu = document.querySelector('.ba-more[open]');
    if (!menu) return;
    menu.open = false;
    menu.querySelector('summary').focus();
  });

  if (!('onpagereveal' in window)) return;

  const pathOf = (url) => {
    try {
      const u = new URL(url, location.href);
      return u.origin === location.origin ? u.pathname : '';
    } catch {
      return '';
    }
  };
  // '/' is home, '/<id>/' a demo, '/projects/<id>/' a case study ('/mcp/' is mcp-surface's).
  const place = (path) => {
    if (path === '/') return { kind: 'home' };
    if (path === '/mcp/') return { kind: 'case', id: 'mcp-surface' };
    const m = /^\/(projects\/)?([^/]+)\/$/.exec(path);
    return m && IDS.includes(m[2]) ? { kind: m[1] ? 'case' : 'demo', id: m[2] } : { kind: '' };
  };
  // The project two pages share, or '' when this navigation should not animate.
  const pair = (from, to) => {
    const a = place(from);
    const b = place(to);
    const kinds = `${a.kind}>${b.kind}`;
    if (kinds === 'home>demo' || kinds === 'home>case') return b.id;
    if (kinds === 'demo>home') return a.id;
    return kinds === 'case>demo' && a.id === b.id ? a.id : '';
  };

  let named = null;
  const unname = () => {
    if (named) named.style.viewTransitionName = '';
    named = null;
  };
  // Names the one shared element, if at least a quarter of it is on screen.
  const name = (id) => {
    unname();
    const scope = place(location.pathname).kind === 'home' ? document.getElementById(id) : document;
    const el = scope && (scope.matches?.('[data-ba-stage]') ? scope : scope.querySelector('[data-ba-stage]'));
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const w = Math.min(r.right, root.clientWidth) - Math.max(r.left, 0);
    const h = Math.min(r.bottom, root.clientHeight) - Math.max(r.top, 0);
    if (w <= 0 || h <= 0 || w * h < 0.25 * r.width * r.height) return false;
    named = el;
    el.style.viewTransitionName = 'ba-stage';
    return true;
  };
  // Skipping rejects `ready`; WebKit reports that as an uncaught error unless it is handled.
  const skip = (vt) => {
    vt.ready.catch(() => {});
    vt.skipTransition();
  };

  const KEY = 'ba-vt';
  const store = (value) => {
    try {
      if (value) sessionStorage.setItem(KEY, value);
      else sessionStorage.removeItem(KEY);
    } catch {}
  };

  // Where a click is about to go, for browsers whose pageswap has no navigation activation.
  let clicked = '';
  addEventListener('click', (e) => { clicked = pathOf(e.target.closest?.('a[href]')?.href ?? ''); }, true);

  addEventListener('pageswap', (e) => {
    if (!e.viewTransition) return;
    const url = e.activation?.entry?.url;
    const to = url ? pathOf(url) : clicked;
    clicked = '';
    const id = to && pair(location.pathname, to);
    if (!id || !name(id)) {
      store('');
      skip(e.viewTransition);
      return;
    }
    store(JSON.stringify({ from: location.pathname, to }));
  });

  addEventListener('pagereveal', (e) => {
    if (!e.viewTransition) return;
    let from = pathOf(window.navigation?.activation?.from?.url ?? '');
    if (!from) {
      try {
        const v = JSON.parse(sessionStorage.getItem(KEY) ?? 'null');
        if (v?.to === location.pathname) from = v.from;
      } catch {}
    }
    store('');
    const id = from && pair(from, location.pathname);
    if (!id || !name(id)) {
      skip(e.viewTransition);
      return;
    }
    e.viewTransition.finished.finally(unname);
  });

  addEventListener('pageshow', (e) => { if (e.persisted) unname(); });
})();
