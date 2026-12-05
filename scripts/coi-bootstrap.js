(() => {
  if (window !== window.top || !window.isSecureContext || !navigator.serviceWorker) return;
  const reloadKey = 'madobe.coiReload';
  if (window.crossOriginIsolated) {
    sessionStorage.removeItem(reloadKey);
    return;
  }
  if (window.crossOriginIsolated !== false || sessionStorage.getItem(reloadKey)) return;

  const workers = navigator.serviceWorker;
  const reloadWhenControlled = () => {
    if (!workers.controller || sessionStorage.getItem(reloadKey)) return;
    sessionStorage.setItem(reloadKey, '1');
    location.reload();
  };
  workers.addEventListener('controllerchange', reloadWhenControlled);
  const workerUrl = new URL('coi-serviceworker.js', document.currentScript.src);
  workers.register(workerUrl).then(reloadWhenControlled).catch(error => console.error('Could not enable cross-origin isolation', error));
})();
