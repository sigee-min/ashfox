const siteCopy = JSON.parse(document.body.dataset.siteCopy);

const siteHeader = document.querySelector('.site-header');
if (siteHeader && document.body.classList.contains('landing-page')) {
  const syncHeaderSurface = () => {
    siteHeader.classList.toggle('is-scrolled', window.scrollY > 12);
  };
  syncHeaderSurface();
  window.addEventListener('scroll', syncHeaderSurface, { passive: true });
}

const currentYear = String(new Date().getFullYear());
for (const target of document.querySelectorAll('[data-current-year]')) {
  target.textContent = currentYear;
}

const copyWithTextarea = (text) => {
  if (typeof document.execCommand !== 'function') return false;
  const previous = document.activeElement;
  const fallback = document.createElement('textarea');
  fallback.value = text;
  fallback.setAttribute('readonly', '');
  fallback.style.position = 'fixed';
  fallback.style.opacity = '0';
  try {
    document.body.append(fallback);
    fallback.select();
    return document.execCommand('copy');
  } finally {
    const restoreFocus = document.activeElement === fallback;
    fallback.remove();
    if (restoreFocus) previous?.focus?.({ preventScroll: true });
  }
};

// The shell owns the clipboard transport for both its controls and the separately bundled Studio.
window.ashfoxCopyText = async (text) => {
  try {
    if (typeof navigator.clipboard?.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
    return copyWithTextarea(text);
  } catch {
    return false;
  }
};

const agentInstructionButtons = [
  ...document.querySelectorAll('[data-copy-agent-instruction]'),
].filter((button) => button instanceof HTMLButtonElement);
const agentInstructionFeedback = [...document.querySelectorAll('[data-copy-feedback]')].filter(
  (feedback) => feedback instanceof HTMLElement,
);
let agentInstructionResetTimer = 0;

const resetAgentInstructionState = () => {
  for (const button of agentInstructionButtons) {
    button.dataset.copied = 'false';
    button.disabled = false;
    const state = button.querySelector('[data-copy-state]');
    if (state instanceof HTMLElement) {
      state.textContent = state.dataset.defaultState ?? state.textContent ?? 'Copy';
    }
  }
  for (const feedback of agentInstructionFeedback) {
    delete feedback.dataset.state;
    feedback.textContent = feedback.dataset.defaultFeedback ?? '';
  }
};

const setAgentInstructionState = (status) => {
  for (const button of agentInstructionButtons) {
    button.disabled = status === 'copying';
    button.dataset.copied = String(status === 'success');
    const state = button.querySelector('[data-copy-state]');
    if (!(state instanceof HTMLElement)) continue;
    if (status === 'success') {
      state.textContent = state.dataset.copiedState ?? siteCopy.copied;
    } else if (status === 'copying') {
      state.textContent = siteCopy.copying;
    } else if (status === 'error') {
      state.textContent = siteCopy.retry;
    }
  }
  for (const feedback of agentInstructionFeedback) {
    feedback.dataset.state = status;
    feedback.textContent =
      status === 'success'
        ? siteCopy.copySuccess
        : status === 'copying'
          ? siteCopy.copying
          : siteCopy.copyFailed;
  }
};

for (const button of agentInstructionButtons) {
  button.addEventListener('click', async () => {
    const instruction = button.dataset.instruction?.trim();
    if (!instruction) return;
    window.clearTimeout(agentInstructionResetTimer);
    setAgentInstructionState('copying');
    try {
      const copied = await window.ashfoxCopyText(instruction);
      setAgentInstructionState(copied ? 'success' : 'error');
    } finally {
      for (const instructionButton of agentInstructionButtons) {
        instructionButton.disabled = false;
      }
      agentInstructionResetTimer = window.setTimeout(resetAgentInstructionState, 7_000);
    }
  });
}

for (const block of document.querySelectorAll('.doc-article pre')) {
  const code = block.querySelector('code');
  if (!code) continue;
  const langMatch = code.className.match(/language-([a-z0-9_-]+)/i);
  const langPill = document.createElement('span');
  langPill.className = 'code-lang';
  langPill.setAttribute('aria-hidden', 'true');
  langPill.textContent = langMatch ? langMatch[1] : 'code';
  const button = document.createElement('button');
  button.className = 'copy-code';
  button.type = 'button';
  const labels = block.closest('[data-copy-label]')?.dataset;
  const idleLabel = labels?.copyLabel ?? 'Copy';
  button.textContent = idleLabel;
  button.setAttribute('aria-label', labels?.copyCodeLabel ?? 'Copy code');
  const status = document.createElement('span');
  status.className = 'copy-status';
  status.setAttribute('role', 'status');
  let revision = 0;
  let resetTimer;
  const reset = () => {
    button.textContent = idleLabel;
    status.textContent = '';
  };
  button.addEventListener('click', async () => {
    const attempt = ++revision;
    window.clearTimeout(resetTimer);
    reset();
    const copied = await window.ashfoxCopyText(code.textContent ?? '');
    if (attempt !== revision) return;
    button.textContent = copied
      ? (labels?.copiedLabel ?? siteCopy.copied)
      : (labels?.copyFailedLabel ?? 'Copy failed');
    status.textContent = button.textContent;
    resetTimer = window.setTimeout(reset, 1_200);
  });
  block.append(langPill, button, status);
}

const tocLinks = [...document.querySelectorAll('.page-toc a')];
if (tocLinks.length > 0 && 'IntersectionObserver' in window) {
  const linksById = new Map(tocLinks.map((link) => [link.getAttribute('href')?.slice(1), link]));
  const observer = new IntersectionObserver(
    (entries) => {
      const visible = entries.find((entry) => entry.isIntersecting);
      if (!visible) return;
      for (const link of tocLinks) link.removeAttribute('aria-current');
      linksById.get(visible.target.id)?.setAttribute('aria-current', 'true');
    },
    { rootMargin: '-15% 0px -70% 0px' },
  );
  for (const id of linksById.keys()) {
    const heading = document.getElementById(id);
    if (heading) observer.observe(heading);
  }
}

for (const menu of document.querySelectorAll('[data-language-menu]')) {
  document.addEventListener('click', (event) => {
    if (!menu.contains(event.target)) menu.open = false;
  });
  menu.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && menu.open) {
      event.preventDefault();
      menu.open = false;
      menu.querySelector('summary').focus();
    }
  });
  menu.addEventListener('focusout', (event) => {
    if (!menu.contains(event.relatedTarget)) menu.open = false;
  });
  const links = [...menu.querySelectorAll('[data-language-link]')].map((link) => [
    link,
    link.getAttribute('href'),
  ]);
  // The studio keeps its selection in the query (pushState/replaceState fire no event), so
  // the target is recomputed whenever the menu opens or a link is used, not only on hashchange.
  const syncSection = () => {
    const query = window.location.search;
    for (const [link, route] of links) {
      const keepQuery = /\/assets\/$/u.test(route) ? query : '';
      link.href = `${route}${keepQuery}${window.location.hash}`;
    }
  };
  syncSection();
  menu.addEventListener('toggle', syncSection);
  for (const [link] of links) link.addEventListener('click', syncSection);
  window.addEventListener('hashchange', syncSection);
  window.addEventListener('popstate', syncSection);
}
