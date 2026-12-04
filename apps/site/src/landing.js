const writeClipboardText = async (text) => {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const el = document.createElement('textarea');
  el.value = text;
  el.setAttribute('readonly', '');
  el.style.position = 'fixed';
  el.style.opacity = '0';
  document.body.append(el);
  el.select();
  const ok = document.execCommand('copy');
  el.remove();
  if (!ok) throw new Error('Clipboard unavailable.');
};

const initHeroKineticTitle = () => {
  const heading = document.querySelector('.hero-title-group h1');
  if (!heading) return;
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const words = heading.textContent?.trim().split(/\s+/).filter(Boolean) || [];
  if (words.length <= 1) return;
  heading.textContent = '';
  words.forEach((word, index) => {
    if (index > 0) heading.append(document.createTextNode(' '));
    const span = document.createElement('span');
    span.className = 'hero-word';
    span.style.setProperty('--word-index', String(index));
    span.textContent = word;
    heading.append(span);
  });
  heading.classList.add('is-kinetic');
};

const initHeroAtmosphere = () => {
  const hero = document.querySelector('.world-hero');
  const light = hero?.querySelector('[data-hero-light]');
  if (!hero || !light) return;
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  if (!window.matchMedia('(pointer: fine)').matches) return;

  const pos = { targetX: 0, targetY: 0, currentX: 0, currentY: 0, rafId: 0 };
  const step = () => {
    pos.rafId = 0;
    pos.currentX += (pos.targetX - pos.currentX) * 0.14;
    pos.currentY += (pos.targetY - pos.currentY) * 0.14;
    light.style.transform = `translate3d(${pos.currentX.toFixed(1)}px, ${pos.currentY.toFixed(1)}px, 0)`;
    if (Math.abs(pos.targetX - pos.currentX) > 0.2 || Math.abs(pos.targetY - pos.currentY) > 0.2) {
      pos.rafId = window.requestAnimationFrame(step);
    }
  };
  hero.addEventListener(
    'pointermove',
    (event) => {
      const rect = hero.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      pos.targetX = ((event.clientX - rect.left) / rect.width - 0.5) * 180;
      pos.targetY = ((event.clientY - rect.top) / rect.height - 0.5) * 110;
      light.dataset.active = 'true';
      if (!pos.rafId) pos.rafId = window.requestAnimationFrame(step);
    },
    { passive: true },
  );
  hero.addEventListener('pointerleave', () => {
    light.dataset.active = 'false';
    pos.targetX = 0;
    pos.targetY = 0;
    if (!pos.rafId) pos.rafId = window.requestAnimationFrame(step);
  });
};

const bindEngineCopyButton = (btn) => {
  let timer = 0;
  btn.addEventListener('click', async () => {
    const code = btn.closest('.engine-code-col')?.querySelector('[data-engine-code]')?.textContent;
    if (!code) return;
    window.clearTimeout(timer);
    try {
      await writeClipboardText(code);
      btn.dataset.copied = 'true';
      btn.textContent = btn.dataset.copiedLabel || HERO_COPY.copied || 'Copied';
    } catch {
      btn.dataset.copied = 'false';
      btn.textContent = HERO_COPY.retry || 'Retry';
    }
    timer = window.setTimeout(() => {
      btn.dataset.copied = 'false';
      btn.textContent = btn.dataset.defaultLabel || HERO_COPY.copy || 'Copy';
    }, 1800);
  });
};

const initEngineShowcase = () => {
  const root = document.querySelector('[data-engine-showcase]');
  if (!root) return;
  const tabs = [...root.querySelectorAll('[data-engine-tab]')];
  const panels = [...root.querySelectorAll('[data-engine-panel]')];
  for (const tab of tabs) {
    tab.addEventListener('click', () => {
      const target = tab.dataset.engineTab;
      for (const t of tabs) {
        const active = t.dataset.engineTab === target;
        t.setAttribute('aria-selected', String(active));
        t.setAttribute('aria-pressed', String(active));
      }
      for (const panel of panels) {
        panel.hidden = panel.dataset.enginePanel !== target;
      }
    });
  }
  for (const btn of root.querySelectorAll('[data-copy-engine-code]')) {
    bindEngineCopyButton(btn);
  }
};

const initDragCue = () => {
  const stage = document.querySelector('[data-live-model]');
  const cue = document.querySelector('[data-drag-cue]');
  if (!stage || !cue) return;
  stage.addEventListener('pointerdown', () => cue.classList.add('is-dismissed'), { once: true });
};

const initScrollReveal = () => {
  const nodes = [...document.querySelectorAll('[data-reveal]')];
  if (!nodes.length) return;
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduced || typeof IntersectionObserver === 'undefined') {
    for (const el of nodes) el.dataset.revealed = 'true';
    return;
  }
  const io = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        entry.target.dataset.revealed = 'true';
        io.unobserve(entry.target);
      }
    },
    { threshold: 0.08 },
  );
  for (const el of nodes) io.observe(el);
};

const initReplayModal = () => {
  const dialog = document.querySelector('[data-replay-dialog]');
  const video = document.querySelector('[data-replay-video]');
  const title = document.querySelector('[data-replay-title]');
  const fileLink = document.querySelector('[data-replay-file]');
  const errEl = document.querySelector('[data-replay-error]');
  const closeBtn = document.querySelector('[data-replay-close]');
  if (!dialog || !video) return;

  let opener = null;
  const closeModal = () => {
    video.pause();
    video.removeAttribute('src');
    video.load();
    document.body.classList.remove('replay-open');
    if (dialog.open) dialog.close();
    opener?.focus();
  };
  for (const trigger of document.querySelectorAll('[data-replay]')) {
    trigger.addEventListener('click', (event) => {
      event.preventDefault();
      opener = trigger;
      if (errEl) errEl.hidden = true;
      if (title) title.textContent = trigger.dataset.replayName || '';
      if (fileLink) fileLink.href = trigger.href;
      video.poster = trigger.dataset.replayPoster || '';
      video.src = trigger.href;
      document.body.classList.add('replay-open');
      dialog.showModal();
    });
  }
  video.addEventListener('error', () => {
    if (errEl) errEl.hidden = false;
  });
  closeBtn?.addEventListener('click', closeModal);
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    closeModal();
  });
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) closeModal();
  });
};

initHeroKineticTitle();
initHeroAtmosphere();
initEngineShowcase();
initLiveDiffPlayground();
initDragCue();
initScrollReveal();
initReplayModal();
