import assert from 'node:assert/strict';
import { createRequire, registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);

// Count the actual geometry calls while exercising the stage's media and canvas listeners.
{
  const contractsUrl = pathToFileURL(require.resolve('@ashfox/internal-contracts')).href;
  const spyUrl =
    'data:text/javascript,' +
    encodeURIComponent(`
    import { mock } from 'node:test';
    import { computeWaveformBars as compute } from ${JSON.stringify(contractsUrl)};
    export const computeWaveformBars = mock.fn(compute);
  `);
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === '@ashfox/internal-contracts' && context.parentURL?.endsWith('?playback')) {
        return { url: spyUrl, shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  const { initStageAudio } = await import('../src/studio/stageAudio.js?playback').finally(() =>
    hooks.deregister(),
  );
  const { mock } = (await import(spyUrl)).computeWaveformBars;
  const frames = new Map();
  let frameId = 0;
  globalThis.window = {
    requestAnimationFrame(fn) {
      frames.set(++frameId, fn);
      return frameId;
    },
    cancelAnimationFrame: (id) => frames.delete(id),
  };
  const tick = () => {
    const [[id, fn]] = frames;
    frames.delete(id);
    fn();
  };
  let draws = 0;
  let headX;
  let colors = [];
  let heights = [];
  let resize;
  globalThis.ResizeObserver = class {
    constructor(callback) {
      resize = callback;
    }
    observe() {}
  };
  const ctx = {
    setTransform() {},
    clearRect() {
      draws++;
      colors = [];
      heights = [];
    },
    beginPath() {},
    roundRect(_x, _y, _width, height) {
      heights.push(height);
    },
    fill() {
      colors.push(this.fillStyle);
    },
    fillRect(x) {
      headX = x;
    },
  };
  const canvas = Object.assign(new EventTarget(), {
    clientWidth: 100,
    clientHeight: 60,
    getContext: () => ctx,
    getBoundingClientRect: () => ({ left: 0, width: 100 }),
  });
  const audio = Object.assign(new EventTarget(), {
    currentTime: 0,
    duration: 4,
    readyState: 1,
    paused: true,
    pause() {},
  });
  const alternate = Object.assign(new EventTarget(), { setAttribute() {} });
  const elements = {
    '[data-audio-canvas]': canvas,
    '[data-studio-audio]': audio,
    '[data-stage-audio]': {},
    '[data-audio-variant="alternate"]': alternate,
  };
  const stage = initStageAudio({ querySelector: (key) => elements[key] }, {});
  const entry = { peaks: [1, 0.5], alternateHref: 'alt.wav', alternatePeaks: [0.5, 1] };
  stage.show(entry);
  tick();
  audio.paused = false;
  audio.dispatchEvent(new Event('play'));
  for (const time of [1, 2, 3]) {
    audio.currentTime = time;
    const before = draws;
    audio.dispatchEvent(new Event('timeupdate'));
    assert.equal(draws, before);
    tick();
    assert.equal(headX, time * 25 - 1);
    assert.equal(colors[1], time >= 2 ? '#e69a43' : 'rgba(208, 214, 224, 0.26)');
  }
  audio.paused = true;
  audio.dispatchEvent(new Event('pause'));
  canvas.dispatchEvent(Object.assign(new Event('pointerdown'), { clientX: 25 }));
  assert.equal(audio.currentTime, 1);
  assert.equal(headX, 24);
  assert.equal(mock.callCount(), 1);
  alternate.dispatchEvent(new Event('click'));
  assert.equal(mock.callCount(), 2);
  assert.equal(mock.calls[1].arguments[0], entry.alternatePeaks);
  assert.deepEqual(heights, [18, 36]);
  canvas.clientWidth = 200;
  resize();
  assert.equal(headX, 49);
  canvas.clientHeight = 80;
  resize();
  assert.deepEqual(heights, [28, 56]);
  audio.currentTime = 4;
  audio.dispatchEvent(new Event('timeupdate'));
  assert.equal(headX, 198);
  assert.equal(mock.callCount(), 4);
  assert.equal(mock.calls[3].arguments[1].height, 80);
  stage.show({});
  tick();
  assert.deepEqual(colors, []);
  assert.equal(mock.callCount(), 5);
  delete globalThis.window;
  delete globalThis.ResizeObserver;
}

class DelayedAudio extends EventTarget {
  sources = [];
  playCalls = 0;
  currentTime = 0;
  duration = NaN;
  readyState = 0;
  paused = true;

  set src(url) {
    this.sources.push(url);
    this.currentTime = 0;
    this.duration = NaN;
    this.readyState = 0;
    this.paused = true;
  }

  play() {
    this.playCalls++;
    this.paused = false;
    this.dispatchEvent(new Event('play'));
    return Promise.resolve();
  }

  pause() {
    this.paused = true;
    this.dispatchEvent(new Event('pause'));
  }

  loadMetadata(duration) {
    this.duration = duration;
    this.readyState = 1;
    this.dispatchEvent(new Event('loadedmetadata'));
  }
}

const { initStageAudio } = await import('../src/studio/stageAudio.js');
const audioFixture = () => {
  const audio = new DelayedAudio();
  const button = () => Object.assign(new EventTarget(), { setAttribute() {} });
  const base = button();
  const alternate = button();
  const canvas = Object.assign(new EventTarget(), {
    getContext: () => null,
    getBoundingClientRect: () => ({ left: 0, width: 100 }),
  });
  const elements = {
    '[data-stage-audio]': {},
    '[data-studio-audio]': audio,
    '[data-audio-canvas]': canvas,
    '[data-audio-variant="base"]': base,
    '[data-audio-variant="alternate"]': alternate,
  };
  const stage = initStageAudio({ querySelector: (key) => elements[key] }, {});
  stage.show({ outputHref: 'base.wav', alternateHref: 'alt.wav', meta: { durationSec: 8 } });
  return {
    audio,
    stage,
    clickBase: () => base.dispatchEvent(new Event('click')),
    clickAlternate: () => alternate.dispatchEvent(new Event('click')),
    seek: (clientX) => canvas.dispatchEvent(Object.assign(new Event('pointerdown'), { clientX })),
  };
};

globalThis.window = { requestAnimationFrame: () => 1, cancelAnimationFrame() {} };

// Selecting the active variant must preserve deferred seeks and uninterrupted playback.
{
  const { audio, stage, clickBase, clickAlternate, seek } = audioFixture();
  assert.deepEqual(audio.sources, ['base.wav']);
  seek(25);
  clickBase();
  assert.deepEqual(audio.sources, ['base.wav']);
  assert.equal(audio.currentTime, 0);
  audio.loadMetadata(8);
  assert.equal(audio.currentTime, 2);
  stage.togglePlay();
  clickBase();
  assert.equal(audio.currentTime, 2);
  assert.equal(audio.paused, false);
  assert.equal(audio.playCalls, 1);
  assert.deepEqual(audio.sources, ['base.wav']);

  clickAlternate();
  audio.loadMetadata(12);
  assert.equal(audio.currentTime, 0);
  seek(75);
  assert.equal(audio.currentTime, 9);
  clickAlternate();
  assert.equal(audio.currentTime, 9);
  assert.equal(audio.paused, false);
  assert.equal(audio.playCalls, 2);
  assert.deepEqual(audio.sources, ['base.wav', 'alt.wav']);

  clickBase();
  audio.loadMetadata(8);
  assert.equal(audio.currentTime, 0);
  assert.equal(audio.playCalls, 3);
  assert.deepEqual(audio.sources, ['base.wav', 'alt.wav', 'base.wav']);
}

// A variant switch drops its previous seek regardless of whether metadata had loaded.
{
  const { audio, clickBase, clickAlternate, seek } = audioFixture();
  seek(75);
  clickAlternate();
  audio.loadMetadata(12);
  assert.equal(audio.currentTime, 0);
  seek(50);
  assert.equal(audio.currentTime, 6);
  clickBase();
  audio.loadMetadata(8);
  assert.equal(audio.currentTime, 0);

  clickAlternate();
  seek(25);
  clickBase();
  audio.loadMetadata(8);
  assert.equal(audio.currentTime, 0);

  clickAlternate();
  seek(25);
  clickBase();
  clickAlternate();
  audio.loadMetadata(12);
  assert.equal(audio.currentTime, 0);
  assert.equal(audio.playCalls, 0);

  clickBase();
  clickAlternate();
  seek(50);
  clickAlternate();
  audio.loadMetadata(12);
  assert.equal(audio.currentTime, 6);
}

// Showing a new asset still loads its base variant, even if base was selected already.
{
  const { audio, stage, clickAlternate, seek } = audioFixture();
  seek(75);
  stage.show({ outputHref: 'next.wav', meta: { durationSec: 4 } });
  assert.deepEqual(audio.sources, ['base.wav', 'next.wav']);
  audio.loadMetadata(4);
  assert.equal(audio.currentTime, 0);
  seek(50);
  clickAlternate();
  assert.equal(audio.currentTime, 2);
  assert.deepEqual(audio.sources, ['base.wav', 'next.wav']);
}

delete globalThis.window;

console.log('stageAudio tests passed');
