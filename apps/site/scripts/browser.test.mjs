import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist');
const chrome =
  process.env.ASHFOX_CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const harness = `<!doctype html><html data-missing="false"><meta charset="utf-8"><style>body{margin:0}iframe{border:0;width:100vw;height:100vh}</style><img src="/hold" hidden><iframe src="/"></iframe><pre id="status">running</pre><script>
const test = async () => {
  const w = document.querySelector('iframe').contentWindow, d = w.document;
  const pageErrors = [];
  w.addEventListener('error', (event) => pageErrors.push(event.message || 'Runtime error'));
  w.addEventListener('unhandledrejection', (event) => pageErrors.push(String(event.reason)));
  const q = selector => d.querySelector(selector);
  const copy = JSON.parse(d.body.dataset.siteCopy);
  const until = async (fn, message) => { for(let i=0;i<200;i++){if(fn())return;await new Promise(r=>setTimeout(r,50));}throw Error(message); };
  const check = (value, message) => { if(!value)throw Error(message); };
  await until(() => q('[data-live-model]')?.dataset.ready === 'true' || q('[data-model-status]')?.textContent === copy.modelFailed, 'No model or fallback');
  const setup = q('[data-copy-agent-instruction]');
  check(!q('.asset-rail') && !q('.hero-examples'), 'Retired example navigation must not appear');
  check(!q('[data-quickstart-tabs]') && !q('[data-quickstart-tab]') && !q('#qs-panel-cli') && !q('[data-copy-cli]'), 'Retired CLI quickstart tabs must not appear');
  let copiedText = '';
  Object.defineProperty(w.navigator, 'clipboard', {configurable:true, value:{writeText:async text => {copiedText=text;}}});
  check(q('[data-engine-panel="three"] [data-engine-code]')?.textContent.includes('runtime.update(dt)'), 'Three.js snippet missing runtime.update(dt)');
  const feedback = q('[data-copy-feedback]');
  check(feedback.scrollWidth <= feedback.clientWidth, 'Agent instruction must fit its available width');
  check(feedback.getBoundingClientRect().height < 20, 'Agent instruction must remain one small line');
  const finale = q('.landing-finale .button');
  check(finale && d.querySelector(finale.hash) === setup.closest('#quick-start'), 'Final CTA must return to agent setup');
  check(q('.prompt-code')?.textContent.includes('https://ashfox.io/agent.md'), 'One-line setup prompt must be visible');
  check(!q('a[href="/skills/ashfox/files/SKILL.md"]'), 'Skill link must not appear as a separate page link on landing');
  check(setup.closest('.hero-copy'), 'Setup must be available in the hero');
  const centered = () => {
    const button = setup.getBoundingClientRect(), label = setup.querySelector('[data-copy-state]').getBoundingClientRect();
    return Math.abs((button.left + button.right - label.left - label.right) / 2) < 2;
  };
  check(centered(), 'Setup label must be horizontally centered');
  setup.click();
  await until(() => setup.dataset.copied === 'true', 'Setup copy did not succeed');
  check(centered(), 'Copied label must stay centered');
  check(copiedText === setup.dataset.instruction && copiedText.includes('https://ashfox.io/agent.md'), 'Wrong setup prompt copied');
  w.navigator.clipboard.writeText = async () => {throw Error('Clipboard denied');};
  setup.click();
  await until(() => q('[data-copy-feedback]').dataset.state === 'error', 'Clipboard failure not explained');
  check(!setup.disabled, 'Clipboard failure must allow retry');
  w.navigator.clipboard.writeText = async text => {copiedText=text;};
  setup.click();
  await until(() => setup.dataset.copied === 'true', 'Clipboard retry failed');
  for (const engineId of ['three', 'unity', 'godot', 'unreal', 'minecraft']) {
    const engineTab = q(\`[data-engine-tab="\${engineId}"]\`);
    const enginePanel = q(\`[data-engine-panel="\${engineId}"]\`);
    check(engineTab && enginePanel, \`Missing engine tab/panel: \${engineId}\`);
    engineTab.click();
    check(engineTab.getAttribute('aria-selected') === 'true' && !enginePanel.hidden, \`Engine tab \${engineId} did not activate\`);
  }
  const unityCopy = q('[data-engine-panel="unity"] [data-copy-engine-code]');
  q('[data-engine-tab="unity"]').click();
  unityCopy.click();
  await until(() => unityCopy.dataset.copied === 'true', 'Engine code copy failed');
  check(copiedText.includes('Ashfox.Runtime'), 'Wrong engine code copied');
  check(d.querySelectorAll('#domains [data-domain-card]').length === 5, 'Expected 5 domain showcase items');
  check(w.getComputedStyle(q('#domains .pixel-art')).imageRendering === 'pixelated', '2D pixel art must render crisp with image-rendering: pixelated');
  check(q('.studio-editorial-bar a[href$="/assets/"]'), 'Asset Studio link missing in domain showcase');
  check(!q('.comparison-table') && !q('.engine-flag-pill') && !q('.pillar-badge') && !q('.hero-eyebrow') && !q('.section-eyebrow'), 'Retired chrome must not be present');
  await until(() => [...d.querySelectorAll('.hero-title-group h1, .hero-word, .hero-subtitle, .hero-start')].every(el => parseFloat(w.getComputedStyle(el).opacity) === 1), 'Hero typography and prompt bar must settle to opacity 1');
  const heroRect = q('.world-hero').getBoundingClientRect();
  const stageSection = q('.diff-stage-section');
  check(heroRect.top <= 1 && heroRect.height >= w.innerHeight - 1, 'Hero must command full 100svh viewport bleeding to y = 0');
  check(q('.hero-copy').getBoundingClientRect().bottom <= w.innerHeight, 'Hero headline, subtitle, and prompt bar must fit inside 100svh');
  check(stageSection && !stageSection.closest('.world-hero') && stageSection.getBoundingClientRect().top >= heroRect.bottom - 1, 'LiveDiffStage must live in its own section immediately after hero');
  if (w.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    check(q('h1').getAnimations().length === 0 && !q('.hero-word'), 'Reduced motion must disable kinetic title splitting and animation');
  }
  if (w.innerWidth >= 1024) {
    check(!q('.site-header').classList.contains('is-scrolled'), 'Landing header must be borderless at scroll top');
    for (const el of d.querySelectorAll('.site-header a, .site-header summary, .hero-copy p, .hero-copy button, .hero-copy code, .diff-workbench button, .diff-workbench span, .diff-workbench code, .diff-workbench a')) {
      const style = w.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || el.closest('[hidden]')) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      check(parseFloat(style.fontSize) >= 13, 'Above-the-fold text must be >= 13px, got ' + style.fontSize + ' on ' + el.tagName + '.' + el.className);
    }
  }
  if (w.innerWidth <= 640) {
    check([...d.querySelectorAll('[data-engine-tab]')].every(tab => tab.getBoundingClientRect().right <= w.innerWidth + 1), 'Engine tab clipped horizontally on mobile');
    check([...d.querySelectorAll('[data-diff-domain]')].every(tab => tab.getBoundingClientRect().right <= w.innerWidth + 1), 'Diff domain tab clipped horizontally on mobile');
    check([...d.querySelectorAll('[data-diff-token]')].every(btn => btn.getBoundingClientRect().right <= w.innerWidth + 1), 'Diff variant pill clipped horizontally on mobile');
  }
  const menu = q('[data-language-menu]');
  check(menu.closest('.header-actions') && !q('.docs-languages'), 'Language picker must only appear in header');
  check(!menu.open, 'Language list must start closed');
  menu.querySelector('summary').click();
  check(menu.open && menu.querySelectorAll('a').length >= 2, 'Language list did not open');
  menu.dispatchEvent(new w.KeyboardEvent('keydown', {key:'Escape',bubbles:true}));
  check(!menu.open && d.activeElement === menu.querySelector('summary'), 'Escape must close and restore focus');
  menu.querySelector('summary').click(); q('h1').click();
  check(!menu.open, 'Outside click must close language list');
  w.location.hash = 'domains';
  await until(() => [...menu.querySelectorAll('a')].every(link => link.hash === '#domains'), 'Language switch lost current section');
  if (d.documentElement.lang === 'ko') {
    check(q('.header-setup').getAttribute('href') === '/ko/#quick-start', 'Korean install link lost locale');
    check(q('.hero-subtitle').textContent === '결정론적 소스 문법으로 3D 모델, 건축물, VFX, 2D 스프라이트, 스테레오 오디오를 컴파일합니다.', 'Korean landing copy missing');
  }
  check(!q('[data-model-pause]') && !q('[data-native-size]'), 'Retired preview controls must not appear');
  const ready = q('[data-live-model]').dataset.ready === 'true';
  check(ready === (document.documentElement.dataset.missing !== 'true'), 'Normal scenarios require a live renderer; only missing-model scenarios may fall back');
  if (ready) {
    q('[data-live-model]').scrollIntoView({behavior:'instant',block:'center'});
    const sample = () => new Promise(resolve => w.requestAnimationFrame(() => {
      const frame = d.createElement('canvas'); frame.width=64;frame.height=64;
      const context = frame.getContext('2d'); context.drawImage(q('[data-live-model] canvas'),0,0,64,64);
      resolve([...context.getImageData(0,0,64,64).data].join(','));
    }));
    for(let i=0;i<30;i++) await sample();
    let before = await sample();
    if(w.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      await new Promise(resolve=>setTimeout(resolve,150));
      check(await sample() === before, 'Reduced motion must start with a still model');
      q('.view-options summary').click();
      q('[data-model-view="4.71239"]').click();
      check(await sample() !== before, 'Camera alone must change a still model view');
      q('.view-options summary').click();
      before = await sample();
    }
    q('[data-model-motion="wing_display"]').click();
    let changed = false;
    for(let i=0;i<30;i++) { if(await sample() !== before) {changed=true;break;} }
    check(changed,'Selecting a motion must change rendered pixels');
    for(const button of d.querySelectorAll('[data-model-motion]')) { button.click(); check(button.getAttribute('aria-pressed')==='true', 'Motion selection failed'); }
    q('.view-options summary').click(); check(q('.view-options').open, 'Viewpoint controls must expand');
    for(const button of d.querySelectorAll('[data-model-view]')) { check(!button.disabled, 'Camera unavailable'); button.click(); }
  } else check(!q('[data-live-model] img').hidden && [...d.querySelectorAll('[data-model-motion]')].every(button => button.disabled), 'Fallback does not preserve poster');
  check(q('[data-live-model]').getBoundingClientRect().height >= 280, 'Hero 3D stage must remain prominent');
  const sourcePanel = q('.source-window');
  const codeArea = q('.source-code pre');
  check(!sourcePanel.querySelector('details') && codeArea.getBoundingClientRect().height > 0, 'Source must be visible without expanding');
  check(codeArea.tabIndex === 0, 'Code scrolling must be keyboard accessible');
  const sourceHeight = sourcePanel.getBoundingClientRect().height;
  q('[data-diff-domain="structure"]').click();
  await until(() => q('[data-diff-token="scifi_airlock"]'), 'Structure diff tokens missing');
  q('[data-diff-token="scifi_airlock"]').click();
  await until(() => q('[data-source-code]').textContent.includes('scifi_airlock') && q('[data-diff-filepath]').textContent === 'showcase/assets/structures/scifi_airlock.ashfox', 'Structure live diff did not update');
  check(!q('[data-diff-pane="3d"]').hidden && q('[data-diff-studio-link]').href.endsWith('?asset=scifi_airlock'), 'Structure diff pane or link mismatch');

  q('[data-diff-domain="vfx"]').click();
  await until(() => q('[data-diff-token="plasma_bolt"]'), 'VFX diff tokens missing');
  q('[data-diff-token="plasma_bolt"]').click();
  await until(() => q('[data-source-code]').textContent.includes('plasma_bolt') && q('[data-diff-filepath]').textContent === 'showcase/assets/vfx/plasma_bolt.ashfox', 'VFX live diff did not update');
  check(!q('[data-diff-pane="3d"]').hidden, 'VFX diff pane should stay 3D');

  q('[data-diff-domain="2d"]').click();
  await until(() => q('[data-diff-token="ui_inventory_panel"]'), '2D diff tokens missing');
  q('[data-diff-token="ui_inventory_panel"]').click();
  await until(() => q('[data-source-code]').textContent.includes('ui_inventory_panel') && new URL(q('[data-diff-image]').src).pathname.endsWith('ui-inventory-panel.png') && /[?]v=[a-f0-9]{12}$/.test(q('[data-diff-image]').src), '2D live diff did not update');
  q('[data-diff-token="oak_planks"]').click();
  await until(() => !q('[data-diff-tile]').hidden, '2D 3x3 tile diff did not render');

  q('[data-diff-domain="sfx"]').click();
  await until(() => q('[data-diff-token="claw_alt"]'), 'SFX diff tokens missing');
  q('[data-diff-token="claw_alt"]').click();
  await until(() => q('[data-source-code]').textContent.includes('sound claw_hit') && new URL(q('[data-diff-wave]').src).pathname.endsWith('claw-alternate.svg') && /[?]v=[a-f0-9]{12}$/.test(q('[data-diff-wave]').src), 'SFX live diff did not update');
  q('[data-diff-token="energy"]').click();
  await until(() => q('[data-source-code]').textContent.includes('sound energy') && new URL(q('[data-diff-wave]').src).pathname.endsWith('energy.svg') && /[?]v=[a-f0-9]{12}$/.test(q('[data-diff-wave]').src), 'SFX energy diff did not update');

  check(Math.abs(sourcePanel.getBoundingClientRect().height - sourceHeight) < 2, 'Source tabs must preserve panel height');
  q('[data-diff-domain="model"]').click();
  check(q('h1').textContent === 'Assets as Code.', 'Landing H1 mismatch');
  const voxelCanvas = q('.hero-voxel-canvas');
  check(voxelCanvas && voxelCanvas.getBoundingClientRect().width > 0 && voxelCanvas.getBoundingClientRect().height > 0, 'Hero voxel canvas missing or zero-sized');
  check(q('#workflow .audit-terminal'), 'Audit terminal is missing');
  const proofPoints = d.querySelectorAll('#workflow .audit-proof-point');
  const workflowLinks = [...d.querySelectorAll('#workflow .audit-proof-point a')].map(a => a.getAttribute('href'));
  check(proofPoints.length === 3, 'Expected 3 audit proof points in workflow section');
  check(workflowLinks.length === 3 && workflowLinks[0].endsWith('/docs/guides/observe/') && workflowLinks[1].endsWith('/docs/language/reference/') && workflowLinks[2].endsWith('/docs/guides/sdk/'), 'Workflow doc links mismatch');
  q('#domains').scrollIntoView({behavior:'instant',block:'start'});
  await until(() => q('#domains [data-reveal]')?.dataset.revealed === 'true', 'Scroll reveal did not trigger');
  if (w.matchMedia('(prefers-reduced-motion: reduce)').matches) check(q('#domains [data-reveal]').getAnimations().length === 0, 'Reduced motion must skip reveal animation');
  const replay = q('[data-replay-dialog]'), replayVideo = q('[data-replay-video]');
  check(!replay.open && !replayVideo.hasAttribute('src'), 'Replay must start closed without loading video');
  const replayArticle = q('[data-replay]').closest('article');
  for (let index = 0; index < 3; index += 1) {
    const trigger = replayArticle.querySelector('[data-replay]');
    const height = replayArticle.getBoundingClientRect().height;
    const width = replayArticle.getBoundingClientRect().width;
    trigger.focus(); trigger.click();
    check(replay.open && d.body.classList.contains('replay-open'), 'Replay must open a modal and lock background scrolling');
    check(replay.contains(d.activeElement), 'Focus must enter replay');
    check(q('[data-replay-title]').textContent === trigger.dataset.replayName, 'Wrong replay title');
    check(replayVideo.src === trigger.href && replayVideo.poster.endsWith(trigger.dataset.replayPoster), 'Wrong replay video or poster');
    check(replayVideo.controls && !replayVideo.autoplay && replayVideo.paused, 'Replay must use explicit playback');
    check(replayArticle.getBoundingClientRect().width === width, 'Replay must preserve card width when locking scroll');
    check(replayArticle.getBoundingClientRect().height === height && !replayArticle.querySelector('details'), 'Replay must not expand the card');
    check(q('[data-replay-file]').href === trigger.href, 'Direct replay fallback missing');
    await replayVideo.play();
    await until(() => !replayVideo.paused && replayVideo.readyState >= 2, 'Replay video did not play');
    if (index === 0) q('[data-replay-close]').click();
    else if (index === 1) replay.dispatchEvent(new w.Event('cancel', {cancelable:true}));
    else {
      replay.dispatchEvent(new w.PointerEvent('pointerdown', {clientX:0,clientY:0}));
      replay.dispatchEvent(new w.MouseEvent('click', {clientX:0,clientY:0}));
    }
    await until(() => !replay.open && !replayVideo.hasAttribute('src'), 'Closing must unload video');
    check(replayVideo.paused && !d.body.classList.contains('replay-open') && d.activeElement === trigger, 'Closing must stop replay, unlock scroll and restore focus');
  }
  const replayTrigger = q('[data-replay]');
  replayTrigger.click();
  replayVideo.src = '/missing-replay.mp4';
  void replayVideo.play().catch(() => {});
  await until(() => !q('[data-replay-error]').hidden, 'Video failure must explain the direct-file fallback');
  q('[data-replay-close]').click();
  await until(() => !replayVideo.hasAttribute('src'), 'Failed replay must still close');
  replayTrigger.click();
  check(q('[data-replay-error]').hidden && replayVideo.src === replayTrigger.href, 'Reopening must clear the error and restore the chosen video');
  q('[data-replay-close]').click();
  await until(() => !replayVideo.hasAttribute('src'), 'Reopened replay must close');
  check(pageErrors.length === 0, 'Uncaught page errors: ' + pageErrors.join('; '));
  check(d.documentElement.scrollWidth<=w.innerWidth+1, 'Horizontal overflow');
  document.documentElement.dataset.result='passed';document.querySelector('#status').textContent='passed: live model/fallback, motion, views, native PNG, source, sound, responsive layout';
};
document.querySelector('iframe').addEventListener('load',()=>test().catch(error=>{document.documentElement.dataset.result='failed';document.querySelector('#status').textContent=error.stack;}).finally(()=>fetch('/done',{method:'POST',body:JSON.stringify({result:document.documentElement.dataset.result||'',status:document.querySelector('#status').textContent})})));
</script>`;
const studioHarness = `<!doctype html><meta charset="utf-8"><style>body{margin:0}iframe{border:0;width:100vw;height:100vh}</style><img src="/hold" hidden><iframe src="/assets/"></iframe><pre id="status">running</pre><script>
const test = async () => {
  const w = document.querySelector('iframe').contentWindow, d = w.document;
  const q = s => d.querySelector(s), qa = s => [...d.querySelectorAll(s)];
  const until = async (fn, m) => { for(let i=0;i<200;i++){if(fn())return;await new Promise(r=>setTimeout(r,50));}throw Error(m); };
  const check = (v, m) => { if(!v) throw Error(m); };
  const catalogData = await (await fetch('/media/catalog/catalog.json')).json();
  const total = catalogData.length;
  check(total >= 114, \`Expected at least 114 catalog entries, got \${total}\`);
  const domainCounts = Object.entries(
    catalogData.reduce((acc, item) => ((acc[item.domain] = (acc[item.domain] || 0) + 1), acc), {}),
  );
  await until(() => qa('[data-gallery-card]').length === total && qa('[data-catalog-row]').length === total, \`Expected \${total} catalog items\`);
  check(q('[data-studio-app]').dataset.studioMode === 'gallery' && !q('[data-studio-gallery]').hidden, 'Gallery must be default without ?asset=');
  const visibleCards = () => qa('[data-gallery-card]').filter(c => !c.hidden && w.getComputedStyle(c).display !== 'none').length;
  check(visibleCards() === total, \`Expected \${total} visible cards initially\`);
  for (const [domain, expected] of [...domainCounts, ['all', total]]) {
    q(\`[data-domain-tab="\${domain}"]\`).click();
    check(visibleCards() === expected, \`Expected \${expected} cards for domain \${domain}, got \${visibleCards()}\`);
  }
  const search = q('[data-studio-search]');
  search.value = 'zzzz_missing_asset'; search.dispatchEvent(new w.Event('input', {bubbles:true}));
  await until(() => visibleCards() === 0 && !q('[data-gallery-empty]').hidden, 'Empty state did not appear');
  q('[data-gallery-reset]').click();
  await until(() => visibleCards() === total && q('[data-gallery-empty]').hidden, 'Reset filters failed');

  q('[data-gallery-card="griffin"]').click();
  await until(() => q('[data-studio-app]').dataset.studioMode === 'workbench' && !q('[data-studio-workbench]').hidden, 'Workbench did not open from card');
  check(w.location.search.includes('asset=griffin'), 'URL did not sync ?asset=griffin');
  await until(() => q('[data-inspector-3d] canvas'), '3D WebGL canvas did not mount for griffin');
  q('[data-hud-wireframe]').click(); check(q('[data-hud-wireframe]').getAttribute('aria-pressed') === 'true', 'Wireframe toggle failed');
  q('[data-hud-grid]').click(); check(q('[data-hud-grid]').getAttribute('aria-pressed') === 'false', 'Grid toggle failed');
  q('[data-hud-rotate]').click(); check(q('[data-hud-rotate]').getAttribute('aria-pressed') === 'true', 'Auto-rotate toggle failed');
  q('[data-hud-backdrop="slate"]').click(); check(q('[data-stage-3d]').dataset.viewerBackdrop === 'slate', 'Backdrop switch failed');
  q('[data-hud-cam="front"]').click();
  q('[data-motion-speed="2"]').click(); check(q('[data-motion-speed="2"]').getAttribute('aria-pressed') === 'true', 'Speed 2x failed');

  const approxVec = (a, b) => Array.isArray(a) && a.length === 3 && b.every((v, i) => Math.abs(a[i] - v) <= 1e-4);
  const verifyClipReset = async (fromClip, toClip, label) => {
    q(\`[data-clip-btn="\${fromClip}"]\`).click();
    if (q('[data-motion-play]').getAttribute('aria-pressed') === 'true') q('[data-motion-play]').click();
    const scrub = q('[data-motion-scrub]');
    let found = false;
    for (let v = 50; v <= 950; v += 25) {
      scrub.value = String(v); scrub.dispatchEvent(new w.Event('input', {bubbles:true}));
      const s = w.ashfoxViewer.getExpressionVariantScales();
      if (s.some((n) => n.isNeutral && approxVec(n.scale, [0, 0, 0])) && s.some((n) => !n.isNeutral && approxVec(n.scale, [1, 1, 1]))) { found = true; break; }
    }
    check(found, \`No active expression frame for \${label} \${fromClip}\`);
    q(\`[data-clip-btn="\${toClip}"]\`).click();
    for (const phase of ['immediate', 'after frames']) {
      for (const n of w.ashfoxViewer.getExpressionVariantScales()) check(approxVec(n.scale, n.isNeutral ? [1, 1, 1] : [0, 0, 0]), \`\${label} \${fromClip}->\${toClip} (\${phase}): \${n.id} got \${JSON.stringify(n.scale)}\`);
      for (let i = 0; i < 4; i += 1) await new Promise((r) => w.requestAnimationFrame(r));
    }
  };
  await until(() => q('[data-inspector-3d]')?.dataset.ready === 'true' && w.ashfoxViewer?.getExpressionVariantScales().length > 0, 'Griffin 3D model did not finish loading');
  await verifyClipReset('wing_display', 'wing_flap', 'griffin');
  q('[data-catalog-row="fox"]').click();
  await until(() => w.location.search.includes('asset=fox') && q('[data-inspector-3d]')?.dataset.ready === 'true' && q('[data-clip-btn="tail_wag"]') && w.ashfoxViewer.getExpressionVariantScales().some((n) => n.id.startsWith('fox/')), 'Red fox workbench did not load');
  for (const targetClip of ['quad_idle', 'quad_trot']) await verifyClipReset('tail_wag', targetClip, 'fox');

  q('[data-catalog-row="tavern"]').click();
  await until(() => w.location.search.includes('asset=tavern') && q('[data-inspector-title]').textContent.length > 0, 'Tavern structure failed');
  q('[data-catalog-row="flame_cleave"]').click();
  await until(() => w.location.search.includes('asset=flame_cleave') && !q('[data-vfx-replay]').hidden, 'Flame cleave VFX replay button missing');

  q('[data-catalog-row="aethelgard_openworld"]').click();
  await until(() => w.location.search.includes('asset=aethelgard_openworld') && q('[data-inspector-3d]')?.dataset.ready === 'true', 'Aethelgard world failed to load in workbench');
  check(q('[data-hud-cam-mode="fly"]').getAttribute('aria-pressed') === 'true' && !q('[data-spectator-hud]').hidden, 'World asset must default to Fly spectator camera mode');
  const stageEl = q('[data-inspector-3d]');
  const speedBefore = q('[data-spectator-speed]').textContent;
  stageEl.dispatchEvent(new w.WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true }));
  await until(() => q('[data-spectator-speed]').textContent !== speedBefore, 'Mouse wheel did not update fly speed multiplier');
  const wfBefore = q('[data-hud-wireframe]').getAttribute('aria-pressed');
  w.dispatchEvent(new w.KeyboardEvent('keydown', { code: 'KeyW', key: 'w', bubbles: true, cancelable: true }));
  check(q('[data-hud-wireframe]').getAttribute('aria-pressed') === wfBefore, 'KeyW must move spectator camera instead of toggling wireframe in Fly mode');
  w.dispatchEvent(new w.KeyboardEvent('keyup', { code: 'KeyW', key: 'w', bubbles: true }));
  q('[data-hud-cam-mode="orbit"]').click();
  check(q('[data-hud-cam-mode="orbit"]').getAttribute('aria-pressed') === 'true' && q('[data-spectator-hud]').hidden, 'Orbit toggle must hide spectator HUD');
  q('[data-hud-cam-mode="fly"]').click();
  check(q('[data-hud-cam-mode="fly"]').getAttribute('aria-pressed') === 'true' && !q('[data-spectator-hud]').hidden, 'Fly toggle must re-enable spectator HUD');

  q('[data-catalog-row="ui_inventory_panel"]').click();
  await until(() => !q('[data-stage-2d]').hidden && !q('[data-nineslice-stage]').hidden, '9-slice stage failed');
  const nsSlider = q('[data-nineslice-width]');
  nsSlider.value = '300'; nsSlider.dispatchEvent(new w.Event('input', {bubbles:true}));
  check(q('[data-nineslice-box]').style.width === '300px', '9-slice width slider did not resize preview');

  q('[data-catalog-row="oak_planks"]').click();
  await until(() => !q('[data-inspector-tile]').hidden, 'Oak planks 3x3 tile failed');
  q('[data-2d-tile-toggle]').click();
  check(q('[data-inspector-tile]').hidden && !q('[data-inspector-sprite]').hidden, 'Tile 1x/3x3 toggle failed');

  q('[data-catalog-row="claw_hit"]').click();
  await until(() => !q('[data-stage-audio]').hidden && q('[data-audio-canvas]'), 'Audio stage failed');
  const audio = q('[data-studio-audio]');
  check(audio.paused && audio.preload === 'none', 'Audio must not autoplay');
  q('[data-audio-play]').click();
  await until(() => !audio.paused && audio.readyState >= 2, 'Audio play failed');
  q('[data-audio-loop]').click(); check(audio.loop === true, 'Audio loop toggle failed');
  q('[data-audio-variant="alternate"]').click();
  check(audio.src.includes('claw-alternate.wav'), 'Audio alternate seed switch failed');
  audio.pause();
  const canvas = q('[data-audio-canvas]');
  const rect = canvas.getBoundingClientRect();
  canvas.dispatchEvent(new w.PointerEvent('pointerdown', {clientX: rect.left + rect.width * 0.5, clientY: rect.top + 20, bubbles:true}));

  q('[data-inspector-tab="source"]').click();
  await until(() => qa('[data-inspector-code] .code-line').length > 5, 'Syntax-highlighted source lines missing');
  q('[data-inspector-tab="specs"]').click();
  check(!q('[data-panel-specs]').hidden && qa('[data-specs-table] dt').length >= 3, 'Specs tab failed');
  q('[data-inspector-tab="use"]').click();
  check(!q('[data-panel-use]').hidden && qa('[data-use-snippets] .use-card').length >= 4, 'Use snippets tab failed');

  let copied = ''; Object.defineProperty(w.navigator, 'clipboard', {configurable:true, value:{writeText:async t => {copied=t;}}});
  q('[data-copy-asset-prompt]').click();
  await until(() => copied.includes('https://ashfox.io/agent.md'), 'Agent prompt copy failed');

  q('[data-studio-mode-btn="gallery"]').click();
  q('[data-source-tab="stdlib"]').click();
  await until(() => qa('[data-stdlib-card]').length === 211 && w.location.search.includes('source=stdlib'), 'Stdlib catalog did not load 211 cards');
  const visibleStd = () => qa('[data-stdlib-card]').filter(c => !c.hidden && w.getComputedStyle(c).display !== 'none').length;
  check(visibleStd() === 211, 'Expected 211 visible stdlib cards');
  for (const [domain, expected] of [['core', 24], ['model', 67], ['structure', 22], ['vfx', 41], ['sprite', 25], ['sound', 32], ['all', 211]]) {
    q(\`[data-stdlib-domain-tab="\${domain}"]\`).click();
    check(visibleStd() === expected, \`Expected \${expected} stdlib cards for \${domain}, got \${visibleStd()}\`);
  }
  q('[data-stdlib-domain-tab="model"]').click();
  check(q('[data-category-chip="rig"]'), 'Category chips did not populate for stdlib model domain');
  q('[data-category-chip="rig"]').click();
  check(visibleStd() > 0 && visibleStd() < 62, 'Stdlib category chip did not filter');
  q('[data-category-chip="all"]').click();
  search.value = 'BipedRig'; search.dispatchEvent(new w.Event('input', {bubbles:true}));
  await until(() => visibleStd() >= 1 && !q('[data-stdlib-card="std/model/rig/biped"]').hidden, 'Stdlib search for BipedRig failed');
  q('[data-stdlib-card="std/model/rig/biped"]').click();
  await until(() => !q('[data-stage-stdlib]').hidden && q('[data-stdlib-specifier]').textContent === 'std/model/rig/biped', 'Stdlib workbench did not open biped');
  check(w.location.search.includes('source=stdlib') && w.location.search.includes('std='), 'URL did not sync stdlib workbench deep-link');
  check(q('[data-stdlib-import-code]').textContent === 'import "std/model/rig/biped" as biped;', 'Stdlib import snippet mismatch');
  check(q('[data-stdlib-cli-code]').textContent === 'ashfox library std show model/rig/biped', 'Stdlib CLI snippet mismatch');
  q('[data-stdlib-copy-import]').click();
  await until(() => copied === 'import "std/model/rig/biped" as biped;', 'Stdlib import copy failed');
  q('[data-stdlib-copy-cli]').click();
  await until(() => copied === 'ashfox library std show model/rig/biped', 'Stdlib CLI copy failed');
  await until(() => qa('[data-inspector-code] .code-line').length > 10, 'Stdlib syntax-highlighted source missing');
  q('[data-stdlib-used-asset="goblin"]').click();
  await until(() => q('[data-studio-app]').dataset.studioSource === 'showcase' && w.location.search.includes('asset=goblin') && q('[data-inspector-3d] canvas'), 'Jump from stdlib usedBy to showcase 3D workbench failed');

  check(d.documentElement.scrollWidth <= w.innerWidth + 1, 'Studio horizontal overflow');
  document.documentElement.dataset.result = 'passed'; document.querySelector('#status').textContent = \`passed: studio \${total} catalog + 211 stdlib + gallery/workbench + 3d/2d/audio + tabs\`;
};
document.querySelector('iframe').addEventListener('load', () => test().catch(e => { document.documentElement.dataset.result = 'failed'; document.querySelector('#status').textContent = e.stack; }).finally(() => fetch('/done',{method:'POST',body:JSON.stringify({result:document.documentElement.dataset.result||'',status:document.querySelector('#status').textContent})})));
</script>`;
const studioDeeplinkHarness = `<!doctype html><meta charset="utf-8"><style>body{margin:0}iframe{border:0;width:100vw;height:100vh}</style><img src="/hold" hidden><iframe src="/assets/?asset=griffin"></iframe><pre id="status">running</pre><script>
const test = async () => {
  const w = document.querySelector('iframe').contentWindow, d = w.document;
  const q = s => d.querySelector(s);
  const until = async (fn, m) => { for(let i=0;i<200;i++){if(fn())return;await new Promise(r=>setTimeout(r,50));}throw Error(m); };
  const check = (v, m) => { if(!v) throw Error(m); };
  await until(() => q('[data-studio-app]')?.dataset.studioMode === 'workbench' && q('[data-inspector-3d] canvas'), 'Deep-link ?asset=griffin did not open workbench');
  check(q('[data-studio-gallery]').hidden && !q('[data-studio-workbench]').hidden, 'Deep-link must hide gallery and show workbench');
  check(d.documentElement.scrollWidth <= w.innerWidth + 1, 'Deep-link horizontal overflow');
  document.documentElement.dataset.result = 'passed'; document.querySelector('#status').textContent = 'passed: studio ?asset=griffin deep-link';
};
document.querySelector('iframe').addEventListener('load', () => test().catch(e => { document.documentElement.dataset.result = 'failed'; document.querySelector('#status').textContent = e.stack; }).finally(() => fetch('/done',{method:'POST',body:JSON.stringify({result:document.documentElement.dataset.result||'',status:document.querySelector('#status').textContent})})));
</script>`;
const studioStdlibDeeplinkHarness = `<!doctype html><meta charset="utf-8"><style>body{margin:0}iframe{border:0;width:100vw;height:100vh}</style><img src="/hold" hidden><iframe src="/assets/?source=stdlib&std=std/model/nature/tree"></iframe><pre id="status">running</pre><script>
const test = async () => {
  const w = document.querySelector('iframe').contentWindow, d = w.document;
  const q = s => d.querySelector(s), qa = s => [...d.querySelectorAll(s)];
  const until = async (fn, m) => { for(let i=0;i<200;i++){if(fn())return;await new Promise(r=>setTimeout(r,50));}throw Error(m); };
  const check = (v, m) => { if(!v) throw Error(m); };
  await until(() => q('[data-studio-app]')?.dataset.studioMode === 'workbench' && !q('[data-stage-stdlib]').hidden && q('[data-stdlib-specifier]')?.textContent === 'std/model/nature/tree', 'Deep-link ?source=stdlib&std=std/model/nature/tree did not open stdlib workbench');
  check(qa('[data-stdlib-params] table tbody tr').length === 1, 'Duplicate params should be deduplicated for std/model/nature/tree');
  const jumpBtn = q('[data-stdlib-jump-import="std/model/motion/nature"]');
  check(Boolean(jumpBtn), 'Clickable import chip missing for std/model/motion/nature');
  jumpBtn.click();
  await until(() => q('[data-stdlib-specifier]')?.textContent === 'std/model/motion/nature', 'Clicking import chip did not jump to std/model/motion/nature');
  check(d.documentElement.scrollWidth <= w.innerWidth + 1, 'Stdlib deep-link horizontal overflow');
  document.documentElement.dataset.result = 'passed'; document.querySelector('#status').textContent = 'passed: studio ?source=stdlib&std= deep-link';
};
document.querySelector('iframe').addEventListener('load', () => test().catch(e => { document.documentElement.dataset.result = 'failed'; document.querySelector('#status').textContent = e.stack; }).finally(() => fetch('/done',{method:'POST',body:JSON.stringify({result:document.documentElement.dataset.result||'',status:document.querySelector('#status').textContent})})));
</script>`;
const docsHarness = `<!doctype html><meta charset="utf-8"><style>body{margin:0}iframe{border:0;width:100vw;height:100vh}</style><img src="/hold" hidden><iframe src="/ko/docs/guides/install/"></iframe><pre id="status">running</pre><script>
const test = async () => {
  const w = document.querySelector('iframe').contentWindow, d = w.document;
  const q = s => d.querySelector(s), qa = s => [...d.querySelectorAll(s)];
  const until = async (fn, m) => { for(let i=0;i<150;i++){if(fn())return;await new Promise(r=>setTimeout(r,50));}throw Error(m); };
  const check = (v, m) => { if(!v) throw Error(m); };
  q('[data-docs-search-open]').click();
  await until(() => q('[data-docs-search-dialog]').open && qa('[data-docs-search-results] a').length >= 1, 'Docs search dialog failed');
  const inp = q('[data-docs-search-input]'); inp.value = 'sound'; inp.dispatchEvent(new w.Event('input', {bubbles:true}));
  await until(() => qa('[data-docs-search-results] a').some(a => a.href.includes('sound')), 'Docs search filter failed');
  q('[data-docs-search-dialog]').close();
  check(qa('.doc-article pre .copy-code').length >= 1, 'Docs code copy buttons missing');
  check(d.documentElement.scrollWidth <= w.innerWidth + 1, 'Docs horizontal overflow');
  document.documentElement.dataset.result = 'passed'; document.querySelector('#status').textContent = 'passed: docs search + copy + toc';
};
document.querySelector('iframe').addEventListener('load', () => test().catch(e => { document.documentElement.dataset.result = 'failed'; document.querySelector('#status').textContent = e.stack; }).finally(() => fetch('/done',{method:'POST',body:JSON.stringify({result:document.documentElement.dataset.result||'',status:document.querySelector('#status').textContent})})));
</script>`;
let testMode = 'landing';
let missingModel = false;
let localePath = '/';

let hold;
// The harness posts its verdict to /done; the runner stops Chrome as soon as it arrives instead of
// waiting for --dump-dom, which can lag tens of seconds behind on software-rendered CI runners.
let onDone;
const CASE_TIMEOUT_MS = Number(process.env.ASHFOX_BROWSER_CASE_TIMEOUT_MS) || 90000;
const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://localhost');
    if (missingModel && /^\/static\/griffin-[a-f0-9]+\.glb$/.test(url.pathname)) {
      response.writeHead(404).end();
      return;
    }
    if (url.pathname === '/hold') {
      hold = response;
      return;
    }
    if (url.pathname === '/done') {
      let body = '';
      for await (const chunk of request) body += chunk;
      hold?.end();
      hold = undefined;
      response.end('done');
      onDone?.(body ? JSON.parse(body) : null);
      return;
    }
    if (url.pathname === '/test') {
      response.setHeader('Content-Type', 'text/html');
      const tpl =
        testMode === 'studio'
          ? studioHarness
          : testMode === 'studio-deeplink'
            ? studioDeeplinkHarness
            : testMode === 'studio-stdlib-deeplink'
              ? studioStdlibDeeplinkHarness
              : testMode === 'docs'
                ? docsHarness
                : harness;
      response.end(
        tpl
          .replace('data-missing="false"', `data-missing="${missingModel}"`)
          .replace(/iframe src="[^"]+"/, `iframe src="${localePath}"`),
      );
      return;
    }
    const relative = url.pathname.endsWith('/') ? `${url.pathname}index.html` : url.pathname;
    const target = path.resolve(root, `.${relative}`);
    if (!target.startsWith(root + path.sep)) {
      response.writeHead(403).end();
      return;
    }
    const mime = {
      '.html': 'text/html',
      '.js': 'text/javascript',
      '.css': 'text/css',
      '.png': 'image/png',
      '.mp4': 'video/mp4',
      '.gif': 'image/gif',
      '.svg': 'image/svg+xml',
      '.glb': 'model/gltf-binary',
      '.wav': 'audio/wav',
      '.json': 'application/json',
      '.ashfox': 'text/plain; charset=utf-8',
    };
    response.setHeader('Content-Type', mime[path.extname(target)] || 'application/octet-stream');
    response.end(await readFile(target));
  } catch {
    response.writeHead(404).end();
  }
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
try {
  for (const [mode, width, reduced, missing, locale = '/'] of [
    ['landing', 1440, false, false],
    ['landing', 390, false, false],
    ['landing', 320, false, false],
    ['landing', 390, true, false],
    ['landing', 390, true, true],
    ['landing', 1440, false, false, '/ko/'],
    ['landing', 390, false, false, '/ko/'],
    ['landing', 320, true, true, '/ko/'],
    ['studio', 1440, false, false, '/assets/'],
    ['studio', 390, false, false, '/ko/assets/'],
    ['studio', 320, false, false, '/assets/'],
    ['studio-deeplink', 1440, false, false, '/assets/?asset=griffin'],
    [
      'studio-stdlib-deeplink',
      1440,
      false,
      false,
      '/assets/?source=stdlib&std=std/model/nature/tree',
    ],
    ['docs', 1440, false, false, '/ko/docs/guides/install/'],
    ['docs', 390, false, false, '/docs/guides/install/'],
  ]) {
    testMode = mode;
    localePath = locale;
    missingModel = missing;
    const profile = await mkdtemp(path.join(tmpdir(), 'ashfox-site-test-'));
    try {
      const report = await new Promise((resolve, reject) => {
        const browser = spawn(
          chrome,
          [
            '--headless=new',
            '--autoplay-policy=no-user-gesture-required',
            '--no-first-run',
            '--no-default-browser-check',
            '--disable-background-networking',
            `--user-data-dir=${profile}`,
            `--window-size=${width},1000`,
            ...(reduced ? ['--force-prefers-reduced-motion'] : []),
            `http://127.0.0.1:${server.address().port}/test`,
          ],
          { stdio: 'ignore' },
        );
        let verdict = null;
        const timeout = setTimeout(() => browser.kill('SIGTERM'), CASE_TIMEOUT_MS);
        onDone = (value) => {
          verdict = value;
          browser.kill('SIGTERM');
        };
        browser.on('error', reject);
        browser.on('close', () => {
          clearTimeout(timeout);
          onDone = undefined;
          resolve(verdict);
        });
      });
      await writeFile(
        path.join(tmpdir(), 'ashfox-landing-browser-last.json'),
        JSON.stringify(report, null, 2),
      );
      assert.equal(
        report?.result,
        'passed',
        report?.status || `no verdict within ${CASE_TIMEOUT_MS}ms`,
      );
      console.log(`Browser verified [${mode}]: ${locale} ${width}px, reduced motion ${reduced}`);
    } finally {
      await rm(profile, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 200,
      });
    }
  }
} finally {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
