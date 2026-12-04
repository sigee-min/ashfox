const checkSetupLayout = ({ d, q, check }) => {
  const setup = q('[data-copy-agent-instruction]');
  check(
    q('[data-engine-panel="three"] [data-engine-code]')?.textContent.includes('runtime.update(dt)'),
    'Three.js snippet missing runtime.update(dt)',
  );
  const feedback = q('[data-copy-feedback]');
  check(
    feedback.scrollWidth <= feedback.clientWidth,
    'Agent instruction must fit its available width',
  );
  check(
    feedback.getBoundingClientRect().height < 20,
    'Agent instruction must remain one small line',
  );
  const finale = q('.landing-finale .button');
  check(
    finale && d.querySelector(finale.hash) === setup.closest('#quick-start'),
    'Final CTA must return to agent setup',
  );
  check(
    q('.prompt-code')?.textContent.includes('https://ashfox.io/agent.md'),
    'One-line setup prompt must be visible',
  );
  check(
    !q('a[href="/skills/ashfox/files/SKILL.md"]'),
    'Skill link must not appear as a separate page link on landing',
  );
  check(setup.closest('.hero-copy'), 'Setup must be available in the hero');
};

const checkClipboardCopy = async ({ w, q, until, check }) => {
  const setup = q('[data-copy-agent-instruction]');
  let copiedText = '';
  Object.defineProperty(w.navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: async (text) => {
        copiedText = text;
      },
    },
  });
  const centered = () => {
    const button = setup.getBoundingClientRect();
    const label = setup.querySelector('[data-copy-state]').getBoundingClientRect();
    return Math.abs((button.left + button.right - label.left - label.right) / 2) < 2;
  };
  check(centered(), 'Setup label must be horizontally centered');
  setup.click();
  await until(() => setup.dataset.copied === 'true', 'Setup copy did not succeed');
  check(centered(), 'Copied label must stay centered');
  check(
    copiedText === setup.dataset.instruction && copiedText.includes('https://ashfox.io/agent.md'),
    'Wrong setup prompt copied',
  );
  w.navigator.clipboard.writeText = async () => {
    throw Error('Clipboard denied');
  };
  setup.click();
  await until(
    () => q('[data-copy-feedback]').dataset.state === 'error',
    'Clipboard failure not explained',
  );
  check(!setup.disabled, 'Clipboard failure must allow retry');
  w.navigator.clipboard.writeText = async (text) => {
    copiedText = text;
  };
  setup.click();
  await until(() => setup.dataset.copied === 'true', 'Clipboard retry failed');
  return { getCopiedText: () => copiedText };
};

const checkEngineTabs = async ({ q, until, check }, getCopiedText) => {
  for (const engineId of ['three', 'unity', 'godot', 'unreal', 'minecraft']) {
    const engineTab = q(`[data-engine-tab="${engineId}"]`);
    const enginePanel = q(`[data-engine-panel="${engineId}"]`);
    check(engineTab && enginePanel, `Missing engine tab/panel: ${engineId}`);
    engineTab.click();
    check(
      engineTab.getAttribute('aria-selected') === 'true' && !enginePanel.hidden,
      `Engine tab ${engineId} did not activate`,
    );
  }
  const unityCopy = q('[data-engine-panel="unity"] [data-copy-engine-code]');
  q('[data-engine-tab="unity"]').click();
  unityCopy.click();
  await until(() => unityCopy.dataset.copied === 'true', 'Engine code copy failed');
  check(getCopiedText().includes('Ashfox.Runtime'), 'Wrong engine code copied');
};

const checkHeroViewportLayout = async ({ w, d, q, until, check }) => {
  check(
    d.querySelectorAll('#domains [data-domain-card]').length === 5,
    'Expected 5 domain showcase items',
  );
  check(
    w.getComputedStyle(q('#domains .pixel-art')).imageRendering === 'pixelated',
    '2D pixel art must render crisp with image-rendering: pixelated',
  );
  check(
    q('.studio-editorial-bar a[href$="/assets/"]'),
    'Asset Studio link missing in domain showcase',
  );
  check(
    !q('.comparison-table') &&
      !q('.engine-flag-pill') &&
      !q('.pillar-badge') &&
      !q('.hero-eyebrow') &&
      !q('.section-eyebrow'),
    'Retired chrome must not be present',
  );
  await until(
    () =>
      [
        ...d.querySelectorAll('.hero-title-group h1, .hero-word, .hero-subtitle, .hero-start'),
      ].every((el) => parseFloat(w.getComputedStyle(el).opacity) === 1),
    'Hero typography and prompt bar must settle to opacity 1',
  );
  const heroRect = q('.world-hero').getBoundingClientRect();
  const stageSection = q('.diff-stage-section');
  check(
    heroRect.top <= 1 && heroRect.height >= w.innerHeight - 1,
    'Hero must command full 100svh viewport bleeding to y = 0',
  );
  check(
    q('.hero-copy').getBoundingClientRect().bottom <= w.innerHeight,
    'Hero headline, subtitle, and prompt bar must fit inside 100svh',
  );
  check(
    stageSection &&
      !stageSection.closest('.world-hero') &&
      stageSection.getBoundingClientRect().top >= heroRect.bottom - 1,
    'LiveDiffStage must live in its own section immediately after hero',
  );
  if (w.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    check(
      q('h1').getAnimations().length === 0 && !q('.hero-word'),
      'Reduced motion must disable kinetic title splitting and animation',
    );
  }
};

const checkResponsiveTypography = ({ w, d, q, check }) => {
  if (w.innerWidth >= 1024) {
    check(
      !q('.site-header').classList.contains('is-scrolled'),
      'Landing header must be borderless at scroll top',
    );
    const selectors =
      '.site-header a, .site-header summary, .hero-copy p, .hero-copy button, .hero-copy code, .diff-workbench button, .diff-workbench span, .diff-workbench code, .diff-workbench a';
    for (const el of d.querySelectorAll(selectors)) {
      const style = w.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || el.closest('[hidden]'))
        continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      check(
        parseFloat(style.fontSize) >= 13,
        `Above-the-fold text must be >= 13px, got ${style.fontSize} on ${el.tagName}.${el.className}`,
      );
    }
  }
  if (w.innerWidth <= 640) {
    check(
      [...d.querySelectorAll('[data-engine-tab]')].every(
        (tab) => tab.getBoundingClientRect().right <= w.innerWidth + 1,
      ),
      'Engine tab clipped horizontally on mobile',
    );
    check(
      [...d.querySelectorAll('[data-diff-domain]')].every(
        (tab) => tab.getBoundingClientRect().right <= w.innerWidth + 1,
      ),
      'Diff domain tab clipped horizontally on mobile',
    );
    check(
      [...d.querySelectorAll('[data-diff-token]')].every(
        (btn) => btn.getBoundingClientRect().right <= w.innerWidth + 1,
      ),
      'Diff variant pill clipped horizontally on mobile',
    );
  }
};

const checkLanguageMenu = async ({ w, d, q, until, check }) => {
  const menu = q('[data-language-menu]');
  check(
    menu.closest('.header-actions') && !q('.docs-languages'),
    'Language picker must only appear in header',
  );
  check(!menu.open, 'Language list must start closed');
  menu.querySelector('summary').click();
  check(menu.open && menu.querySelectorAll('a').length >= 2, 'Language list did not open');
  menu.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  check(
    !menu.open && d.activeElement === menu.querySelector('summary'),
    'Escape must close and restore focus',
  );
  menu.querySelector('summary').click();
  q('h1').click();
  check(!menu.open, 'Outside click must close language list');
  w.location.hash = 'domains';
  await until(
    () => [...menu.querySelectorAll('a')].every((link) => link.hash === '#domains'),
    'Language switch lost current section',
  );
  if (d.documentElement.lang === 'ko') {
    check(
      q('.header-setup').getAttribute('href') === '/ko/#quick-start',
      'Korean install link lost locale',
    );
    check(
      q('.hero-subtitle').textContent ===
        '결정론적 소스 문법으로 3D 모델, 건축물, VFX, 2D 스프라이트, 스테레오 오디오를 컴파일합니다.',
      'Korean landing copy missing',
    );
  }
};

export const landingLayoutHelpers = {
  checkSetupLayout,
  checkClipboardCopy,
  checkEngineTabs,
  checkHeroViewportLayout,
  checkResponsiveTypography,
  checkLanguageMenu,
};
