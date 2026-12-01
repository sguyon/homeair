// The same redacted AirGradient picture on /connect and in the onboarding Monitors step.
window.TokenHelp = {
  bind(root = document) {
    const button = root.querySelector('.token-help-zoom'), dialog = root.querySelector('.token-help-big');
    if (!button || !dialog || button.dataset.bound) return;
    button.dataset.bound = 'true';
    button.addEventListener('click', () => dialog.showModal());
    dialog.querySelector('.token-help-close')?.addEventListener('click', () => dialog.close());
    dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); });
    dialog.addEventListener('close', () => button.focus({ preventScroll: true }));
  }
};
