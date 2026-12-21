// Keep installation off the first page's critical path. Browsers that disable
// Service Workers or Cache Storage can always use ordinary navigation.
export function registerHomeShell() {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
  if (location.search || !['/', '/planner'].includes(location.pathname)) return;
  const register = async () => {
    try {
      await navigator.serviceWorker.register('/home-shell-sw.js', { updateViaCache: 'none' });
    } catch {
      // Storage may be disabled even if the serviceWorker property exists.
    }
  };
  if (document.readyState === 'complete') void register();
  else window.addEventListener('load', register, { once: true });
}
