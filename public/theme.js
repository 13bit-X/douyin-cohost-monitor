(() => {
  const key = 'douyin-monitor-theme';
  const root = document.documentElement;

  function applyTheme(theme) {
    root.dataset.theme = theme === 'light' ? 'light' : 'dark';
    document.querySelector('.theme-switch')?.setAttribute('aria-checked', String(root.dataset.theme === 'dark'));
  }

  try {
    applyTheme(localStorage.getItem(key));
  } catch {
    applyTheme('dark');
  }

  document.addEventListener('DOMContentLoaded', () => {
    const toggle = document.querySelector('.theme-switch');
    toggle.setAttribute('aria-checked', String(root.dataset.theme === 'dark'));
    toggle.hidden = false;
    toggle.addEventListener('click', () => {
      applyTheme(root.dataset.theme === 'dark' ? 'light' : 'dark');
      try {
        localStorage.setItem(key, root.dataset.theme);
      } catch {
        // The current page can still switch themes when storage is unavailable.
      }
    });
  }, { once: true });

  window.addEventListener('storage', event => {
    if (event.key === key || event.key === null) applyTheme(event.newValue);
  });
  window.addEventListener('pageshow', event => {
    if (!event.persisted) return;
    try {
      applyTheme(localStorage.getItem(key));
    } catch {
      // Keep the current theme when storage is unavailable.
    }
  });
})();
