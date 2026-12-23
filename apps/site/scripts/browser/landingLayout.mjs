const checkSetupLayout = ({ w, d, q, check }) => {
  const setups = [...d.querySelectorAll('[data-copy-agent-instruction]')];
  check(setups.length === 2, 'Expected hero and finale agent setup prompts');
  check(setups[0].closest('.hero'), 'Setup must be available in the hero');
  check(setups[1].closest('.finale'), 'Finale must repeat the agent setup');
  const feedback = q('[data-copy-feedback]');
  check(
    feedback.scrollWidth <= feedback.clientWidth,
    'Agent instruction hint must fit its available width',
  );
  check(
    feedback.getBoundingClientRect().height < 20,
    'Agent instruction hint must remain one small line',
  );
  check(
    q('.prompt-text')?.textContent.includes('https://ashfox.io/agent.md'),
    'One-line setup prompt must be visible',
  );
  check(
    !q('a[href="/skills/ashfox/files/SKILL.md"]'),
    'Skill link must not appear as a separate page link on landing',
  );
  const prefix = d.documentElement.lang === 'ko' ? '/ko' : '';
  const footerSetup = q(`.site-footer a[href="${prefix}/#start"]`);
  check(
    footerSetup && d.querySelector(new URL(footerSetup.href).hash) === q('#start'),
    'Footer setup link must return to the hero prompt',
  );
  const header = [...d.querySelectorAll('.site-header a, .site-header summary')].filter(
    (el) => !el.closest('[data-language-menu] nav'),
  );
  check(
    header.map((el) => el.getAttribute('href') ?? el.tagName).join() ===
      `${prefix}/,${prefix}/assets/,${prefix}/docs/,https://github.com/sigee-min/ashfox,SUMMARY`,
    'Header must hold brand, Assets, Docs, GitHub and language in this order',
  );
  for (const [index, el] of header.entries()) {
    const rect = el.getBoundingClientRect();
    check(
      rect.left >= (header[index - 1]?.getBoundingClientRect().right ?? 0) - 1 &&
        rect.right <= w.innerWidth,
      `Header item ${index} overlaps its neighbour or leaves the viewport`,
    );
    check(index === 0 || rect.height >= 44, `Header item ${index} is too small for touch`);
  }
};

const checkClipboardCopy = async ({ w, q, until, check, mockClipboard }) => {
  const setup = q('[data-copy-agent-instruction]');
  let copiedText = '';
  mockClipboard(async (text) => (copiedText = text));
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
};

const checkHeroViewportLayout = ({ w, q, qa, check }) => {
  const heroRect = q('.hero').getBoundingClientRect();
  const headerRect = q('.site-header').getBoundingClientRect();
  check(
    headerRect.top === 0 && Math.abs(heroRect.top - headerRect.bottom) <= 1,
    'Hero must start directly below the header',
  );
  const picture = q('.hero .stage-3d').getBoundingClientRect();
  const limit = w.innerWidth >= 390 ? w.innerHeight : Infinity;
  for (const el of qa('.hero .prompt, .hero .times, .hero [data-stage-toggle]')) {
    const { bottom, height } = el.getBoundingClientRect();
    check(bottom <= limit, `First screen must show ${el.className}`);
    check(height >= 44, `Too small for touch: ${el.className}`);
  }
  check(picture.width >= w.innerWidth - 20, 'The picture must reach both sides of the screen');
  check(picture.height >= w.innerHeight * 0.23, 'The picture must lead the first screen');
  // Text over the picture stands on its own solid block, never on the picture itself.
  for (const el of qa('.hero h1, .hero-lede, .hero .prompt')) {
    check(
      /^rgb\(/u.test(w.getComputedStyle(el).backgroundColor),
      `Hero text needs an opaque ground: ${el.tagName}`,
    );
  }
  check(
    q('#stage').getBoundingClientRect().top >= heroRect.bottom - 1,
    'Stage must follow the hero in its own section',
  );
};

const checkResponsiveTypography = ({ w, d, q, check }) => {
  check(
    /^rgb\(/u.test(w.getComputedStyle(q('.site-header')).backgroundColor),
    'Header must be opaque so that its text never sits on the moving world',
  );
  if (w.innerWidth >= 1024) {
    const selectors = '.site-header a, .site-header summary, .hero-lede, .hero h1, .prompt-text';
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
  for (const el of d.querySelectorAll(
    '.scene-request, .scene-view, .scene-source, .scene-tabs a, #engines a',
  )) {
    check(
      el.getBoundingClientRect().right <= w.innerWidth + 1,
      `Content clipped horizontally: ${el.className || el.tagName}`,
    );
  }
  const rows = new Set([...d.querySelectorAll('.scene-tabs a')].map((tab) => tab.offsetTop));
  check(rows.size === (w.innerWidth > 720 ? 1 : 2), `Kinds of assets stand in ${rows.size} rows`);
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
  w.location.hash = 'engines';
  await until(
    () => [...menu.querySelectorAll('a')].every((link) => link.hash === '#engines'),
    'Language switch lost current section',
  );
  w.history.replaceState(null, '', w.location.pathname + w.location.search);
  w.scrollTo({ top: 0, behavior: 'instant' });
  if (d.documentElement.lang === 'ko') {
    check(
      q('.hero-lede').textContent.startsWith('코딩 에이전트가 게임 에셋을'),
      'Korean landing copy missing',
    );
  }
};

export const landingLayoutHelpers = {
  checkSetupLayout,
  checkClipboardCopy,
  checkHeroViewportLayout,
  checkResponsiveTypography,
  checkLanguageMenu,
};
