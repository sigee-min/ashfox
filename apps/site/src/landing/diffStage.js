const isThreeDomain = (domain) => domain === 'model' || domain === 'structure' || domain === 'vfx';

const parseCatalogHrefs = (raw) => {
  try {
    const parsed = JSON.parse(raw || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
};

const escapeDiffText = (value) =>
  String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

const renderDiffPatch = (prevItem, nextItem, patchEl) => {
  const prevLine = prevItem ? prevItem.codeLine : nextItem.codeLine;
  patchEl.innerHTML = [
    '<span class="diff-ctx">  1  ashfox 1</span>',
    `<span class="diff-del">-    ${escapeDiffText(prevLine)}</span>`,
    `<span class="diff-add">+    ${escapeDiffText(nextItem.codeLine)}</span>`,
  ].join('\n');
  patchEl.classList.remove('is-flashing');
  void patchEl.offsetWidth;
  patchEl.classList.add('is-flashing');
};

const waitForLiveViewer = async () => {
  for (let i = 0; i < 60; i += 1) {
    if (window.ashfoxViewer) return window.ashfoxViewer;
    await new Promise((r) => window.setTimeout(r, 50));
  }
  return null;
};

const motionLabel = (clip) => {
  const key = MOTION_LABEL_KEYS[clip];
  return (key && HERO_COPY[key]) || clip.replaceAll('_', ' ');
};

const rebuild3dControls = (controlsRoot, motions) => {
  const strip = controlsRoot.querySelector('.segmented-strip');
  if (!strip) return;
  strip.innerHTML = '';
  for (const clip of motions) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.modelMotion = clip;
    btn.setAttribute('aria-pressed', 'false');
    btn.textContent = motionLabel(clip);
    strip.append(btn);
  }
  strip.hidden = motions.length === 0;
};

const queryDiffElements = (root) => ({
  filepath: root.querySelector('[data-diff-filepath]'),
  tokens: root.querySelector('[data-diff-tokens]'),
  patch: root.querySelector('[data-diff-patch]'),
  code: root.querySelector('[data-source-code]'),
  pane3d: root.querySelector('[data-diff-pane="3d"]'),
  pane2d: root.querySelector('[data-diff-pane="2d"]'),
  paneSfx: root.querySelector('[data-diff-pane="sfx"]'),
  host3d: root.querySelector('[data-live-model]'),
  controls3d: root.querySelector('[data-diff-3d-controls]'),
  img2d: root.querySelector('[data-diff-image]'),
  tile2d: root.querySelector('[data-diff-tile]'),
  native2d: root.querySelector('[data-diff-native]'),
  label2d: root.querySelector('[data-diff-2d-label]'),
  waveSfx: root.querySelector('[data-diff-wave]'),
  playSfx: root.querySelector('[data-diff-play]'),
  labelSfx: root.querySelector('[data-diff-sfx-label]'),
  audioSfx: root.querySelector('[data-diff-audio]'),
  studioLink: root.querySelector('[data-diff-studio-link]'),
  sourceLink: root.querySelector('[data-diff-source-link]'),
  downloadLink: root.querySelector('[data-diff-download-link]'),
});

const renderOutputPane = (domain, item, els, skipInitial3d, resolveCatalogHref) => {
  const outputHref = resolveCatalogHref(item.outputHref);
  const waveHref = resolveCatalogHref(item.waveHref);
  els.audioSfx.pause();
  const show3d = isThreeDomain(domain);
  els.pane3d.hidden = !show3d;
  els.pane2d.hidden = domain !== '2d';
  els.paneSfx.hidden = domain !== 'sfx';
  if (domain === '2d') {
    els.img2d.hidden = item.tile;
    els.tile2d.hidden = !item.tile;
    els.img2d.src = outputHref;
    els.native2d.src = outputHref;
    els.tile2d.style.backgroundImage = item.tile ? `url(${outputHref})` : '';
    els.label2d.textContent = item.meta;
    return;
  }
  if (domain === 'sfx') {
    els.waveSfx.src = waveHref;
    els.audioSfx.src = outputHref;
    els.labelSfx.textContent = item.meta;
    return;
  }
  if (skipInitial3d) return;
  rebuild3dControls(els.controls3d, item.motions);
  void waitForLiveViewer().then((viewer) => {
    if (!viewer) return;
    void viewer.mount(els.host3d, outputHref, { controlsRoot: els.controls3d, domain });
  });
};

const bindSfxPlayer = (els) => {
  els.playSfx.addEventListener('click', () => {
    if (els.audioSfx.paused) void els.audioSfx.play().catch(() => {});
    else els.audioSfx.pause();
  });
  els.audioSfx.addEventListener('play', () => {
    els.playSfx.textContent = `⏸ ${HERO_COPY.pauseSound || 'Pause'}`;
  });
  els.audioSfx.addEventListener('pause', () => {
    els.playSfx.textContent = `▶ ${HERO_COPY.playSound || 'Play'}`;
  });
};

const selectDiffItem = async (ctx, domain, item, initial) => {
  const { root, els, prefix, resolveCatalogHref, state } = ctx;
  const prev =
    state.activeDomain === domain && state.activeItem.id !== item.id ? state.activeItem : null;
  state.activeDomain = domain;
  state.activeItem = item;
  for (const btn of root.querySelectorAll('[data-diff-token]')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.diffToken === item.id));
  }
  els.filepath.textContent = item.file;
  els.studioLink.href = `${prefix}/assets/?asset=${item.studioId}`;
  els.sourceLink.href = item.sourceHref;
  els.downloadLink.href = resolveCatalogHref(item.outputHref);
  renderDiffPatch(prev || DIFF_ITEMS[domain][1] || item, item, els.patch);
  renderOutputPane(domain, item, els, initial, resolveCatalogHref);
  const token = ++state.fetchSeq;
  try {
    const response = await fetch(item.sourceHref);
    const text = response.ok
      ? (await response.text()).trim().split('\n').slice(0, 14).join('\n')
      : HERO_COPY.sourceFailed || '';
    if (token === state.fetchSeq) els.code.textContent = text;
  } catch {
    if (token === state.fetchSeq) els.code.textContent = HERO_COPY.sourceFailed || '';
  }
};

const switchDiffDomain = (ctx, domain, initial) => {
  if (!DIFF_ITEMS[domain]) return;
  const { root, els, lang } = ctx;
  for (const btn of root.querySelectorAll('[data-diff-domain]')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.diffDomain === domain));
  }
  els.tokens.innerHTML = '';
  for (const item of DIFF_ITEMS[domain]) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'diff-token-btn';
    btn.dataset.diffToken = item.id;
    btn.setAttribute('aria-pressed', 'false');
    btn.textContent = item.label[lang] || item.label.en;
    btn.addEventListener('click', () => void selectDiffItem(ctx, domain, item, false));
    els.tokens.append(btn);
  }
  void selectDiffItem(ctx, domain, DIFF_ITEMS[domain][0], initial);
};

const initLiveDiffPlayground = () => {
  const root = document.querySelector('[data-live-diff]');
  if (!root) return;
  const catalogHrefs = parseCatalogHrefs(root.dataset.catalogVersions);
  const lang = root.dataset.locale || 'en';
  const ctx = {
    root,
    els: queryDiffElements(root),
    lang,
    prefix: lang === 'ko' ? '/ko' : '',
    resolveCatalogHref: (href) => (href && catalogHrefs[href]) || href,
    state: {
      activeDomain: 'model',
      activeItem: DIFF_ITEMS.model[0],
      fetchSeq: 0,
    },
  };
  for (const btn of root.querySelectorAll('[data-diff-domain]')) {
    btn.addEventListener('click', () => switchDiffDomain(ctx, btn.dataset.diffDomain, false));
  }
  bindSfxPlayer(ctx.els);
  switchDiffDomain(ctx, 'model', true);
};
