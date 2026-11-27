(() => {
  const prefix = '/workbench/p2';
  const mounted = location.origin === 'https://localhost:18443' && location.pathname.startsWith(prefix + '/');

  function route(path) {
    if (!mounted || !path.startsWith('/') || path.startsWith('//') || path.includes('\\')) return path;
    const url = new URL(path, location.origin);
    if (url.origin !== location.origin || url.pathname === prefix || url.pathname.startsWith(prefix + '/') ||
        url.pathname === '/api/core' || url.pathname.startsWith('/api/core/')) return path;
    return prefix + url.pathname + url.search + url.hash;
  }

  window.p2Path = route;
  window.p2WorkbenchMounted = mounted;
  if (!mounted) return;

  const fetchFromOrigin = window.fetch.bind(window);
  window.fetch = (input, options) => {
    const request = input instanceof Request ? input : null;
    const url = new URL(request?.url ?? input, location.href);
    if (url.origin !== location.origin || url.username || url.password ||
        !/^\/(api|auth|dam)\//.test(url.pathname)) return fetchFromOrigin(input, options);

    const path = url.pathname + url.search + url.hash;
    const routedPath = route(path);
    if (routedPath === path) return fetchFromOrigin(input, options);
    const destination = new URL(routedPath, location.origin).href;
    return fetchFromOrigin(request ? new Request(destination, request) : destination, options);
  };
})();
