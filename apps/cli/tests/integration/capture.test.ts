import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildStructureBakedMesh,
  buildStructureGlbBytes,
  decodePngBytesRgba,
} from '@ashfox/engine-core';
import { encodeTransportJson } from '@ashfox/internal-contracts';
import {
  DEFAULT_VIEW,
  resolveWorldObservationLook,
} from '@ashfox/render-core/observation/contract';
import { build as esbuild, type BuildOptions } from 'esbuild';
import { testCameraResolver } from '../../../../packages/engine-core/tests/support/camera';
import * as chrome from '../../../../packages/engine-core/tests/support/chromeHarness';
import { CHROME_COMMAND_TIMEOUT_SECONDS, ChromeRenderer } from '../../src/observe/chrome';
import { projectStructurePayload, renderMedia } from '../../src/observe/operations';
import { prepare, sealObservation } from '../../src/observe/prepare';
import { resolveValidatedPreviewView } from '../../src/observe/viewValidation';
import { captureStudio, presetLook } from '../../src/observe/studioLook';
import { worldIntent } from '../../src/observe/worldView';
import {
  testBardingArmorCapture,
  testBardingFlipbookCapture,
  testKnightArmorCapture,
  testKnightFlipbookCapture,
} from './support/armorcapture';
import { assertPng, runCliAsync } from './support/observecheck';
import { inlineBoxSource, testStudioLooks } from './support/studiocapture';
import { bundleObserver, withObserverBundle } from './support/observer';
import { testWorldHarbor } from './support/worldharbor';

const root = path.resolve(__dirname, '../../../..');
const cli = path.join(__dirname, '../../dist/ashfox.cjs');
const showcase = (rel: string) => path.join(root, 'docs/showcase/assets', rel);
const heron = showcase('models/tideline_heron.ashfox');
const gecko = showcase('models/climbing_gecko.ashfox');
const dial = showcase('sprites/wayfinder_dial.ashfox');
const pavilion = showcase('structures/carousel_pavilion.ashfox');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-capture-test-'));

const runAsync = (
  args: readonly string[],
  options: { input?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
) => runCliAsync(args, { cwd: temp, ...options });

const countChromaticPixels = (bytes: Buffer, minChroma = 40): number => {
  const decoded = decodePngBytesRgba(bytes);
  assert.ok(decoded);
  let chromatic = 0;
  for (let i = 0; i < decoded.rgba.length; i += 4) {
    if (decoded.rgba[i + 3]! < 16) continue;
    const [r, g, b] = [decoded.rgba[i]!, decoded.rgba[i + 1]!, decoded.rgba[i + 2]!];
    if (Math.max(r, g, b) - Math.min(r, g, b) >= minChroma) chromatic += 1;
  }
  return chromatic;
};

// A Chrome that stops answering fails the capture with the step that stalled, and leaks no page text.
const checkStalledCommand = async (): Promise<void> => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-stall-'));
  const pidFile = path.join(dir, 'chrome.pid');
  const script = path.join(dir, 'fake-chrome');
  const prevChrome = process.env.ASHFOX_CHROME_PATH;
  const prevSetTimeout = globalThis.setTimeout;
  fs.writeFileSync(
    script,
    `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
const out = fs.createWriteStream(null, { fd: 4 });
let buf = '';
fs.createReadStream(null, { fd: 3 }).on('data', (chunk) => {
  buf += chunk.toString('utf8');
  let i;
  while ((i = buf.indexOf('\\0')) >= 0) {
    const msg = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (msg.method === 'Browser.close') return process.exit(0);
    if (msg.method === process.env.STALL_METHOD || msg.params?.expression === process.env.STALL_METHOD) continue;
    if (msg.method === 'Page.navigate') {
      const url = String(msg.params?.url ?? '');
      if (url.includes('early'))
        out.write(JSON.stringify({ method: 'Page.loadEventFired', sessionId: msg.sessionId }) + '\\0');
      const res = url.includes('fail') ? { frameId: 'f1', errorText: 'net::ERR_SECRET_ERROR' } : {};
      out.write(JSON.stringify({ id: msg.id, result: res }) + '\\0');
      if (!url.includes('fail') && process.env.STALL_METHOD !== 'Page.loadEventFired')
        out.write(JSON.stringify({ method: 'Page.loadEventFired', sessionId: msg.sessionId }) + '\\0');
      continue;
    }
    const res = msg.method === 'Target.createTarget' ? { targetId: 't1' }
      : msg.method === 'Target.attachToTarget' ? { sessionId: 's1' } : {};
    out.write(JSON.stringify({ id: msg.id, result: res }) + '\\0');
  }
});\n`,
    { mode: 0o755 },
  );
  globalThis.setTimeout = ((fn: () => void, ms?: number, ...args: unknown[]) =>
    prevSetTimeout(
      fn,
      ms === CHROME_COMMAND_TIMEOUT_SECONDS * 1000 ? 250 : ms,
      ...args,
    )) as typeof setTimeout;
  try {
    process.env.ASHFOX_CHROME_PATH = script;
    for (const row of [
      {
        stall: 'Runtime.evaluate',
        run: async (r: ChromeRenderer) => {
          await r.start();
          return r.evaluate('SECRET_PAYLOAD_DO_NOT_LOG');
        },
        code: 'capture.timeout',
        want: /Runtime\.evaluate \(evaluate\)/,
      },
      {
        stall: 'AshfoxObserver.waitBatch(1)',
        run: async (r: ChromeRenderer) => {
          await r.start();
          return r.evaluate('AshfoxObserver.waitBatch(1)');
        },
        code: 'capture.timeout',
        want: /Runtime\.evaluate \(evaluate\)/,
      },
      {
        stall: 'Page.loadEventFired',
        run: (r: ChromeRenderer) => r.withPage((p) => p.navigate('http://127.0.0.1/SECRET')),
        code: 'capture.timeout',
        want: /Page\.loadEventFired \(navigate\)/,
      },
      {
        stall: '',
        run: (r: ChromeRenderer) => r.withPage((p) => p.navigate('http://127.0.0.1/fail/SECRET')),
        code: 'capture.render',
        want: /Page\.navigate \(navigate\)/,
        follow: true,
      },
      {
        stall: '',
        run: (r: ChromeRenderer) =>
          r.withPage((p) => p.navigate('http://127.0.0.1/fail-early/SECRET')),
        code: 'capture.render',
        want: /Page\.navigate \(navigate\)/,
        follow: true,
      },
    ]) {
      process.env.STALL_METHOD = row.stall;
      const renderer = new ChromeRenderer({ observerBundle: null });
      await assert.rejects(
        () => row.run(renderer),
        (err: Error & { code?: string }) => {
          assert.equal(err.code, row.code);
          assert.match(err.message, row.want);
          assert.doesNotMatch(err.message, /SECRET/);
          return true;
        },
      );
      if (row.follow) {
        assert.equal((Reflect.get(renderer, 'pending') as Map<unknown, unknown>).size, 0);
        assert.equal((Reflect.get(renderer, 'eventWaiters') as Map<unknown, unknown>).size, 0);
        await renderer.withPage((p) => p.navigate('http://127.0.0.1/ok'));
      }
      await renderer.close();
      assert.equal((Reflect.get(renderer, 'pending') as Map<unknown, unknown>).size, 0);
      assert.equal((Reflect.get(renderer, 'eventWaiters') as Map<unknown, unknown>).size, 0);
      const pid = Number(fs.readFileSync(pidFile, 'utf8'));
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    }
  } finally {
    globalThis.setTimeout = prevSetTimeout;
    if (prevChrome === undefined) delete process.env.ASHFOX_CHROME_PATH;
    else process.env.ASHFOX_CHROME_PATH = prevChrome;
    delete process.env.STALL_METHOD;
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

const boxInputJson = (body: string) =>
  JSON.stringify({
    source: inlineBoxSource.replace(/(\}\s*)$/, `  preview v {\n${body}\n  }\n$1`),
    name: 'box_demo.ashfox',
    files: {},
  });

const withObserver = async (run: (browser: ChromeRenderer) => Promise<void>) =>
  withObserverBundle(
    await bundleObserver(
      path.join(root, 'packages/render-core/src/observation/browser.ts'),
      'AshfoxObserver',
    ),
    run,
  );

const CUT_CAP_SOURCE = `ashfox 1
structure cut_cap_stack {
  size = (6b, 8b, 6b);
  palette {
    base = red_terracotta;
    cap = birch_planks;
    top = cyan_concrete;
    lamp = lantern(hanging = false);
  }
  box { from = (0b, 0b, 0b); to = (5b, 3b, 5b); block = base; }
  box { from = (0b, 3b, 1b); to = (5b, 3b, 4b); block = cap; }
  box { from = (0b, 4b, 0b); to = (5b, 7b, 5b); block = top; }
  set { at = (2b, 6b, 2b); block = lamp; }
  preview slice {
    cutaway = 4; camera = perspective; elevation = 58; azimuth = 35; zoom = 1.18;
    size = (128, 96); background = dark;
  }
  preview slice_gif {
    kind = gif; mode = turntable; cutaway = 4; camera = perspective; elevation = 58;
    azimuth = 35; zoom = 1.18; size = (128, 96); duration = 0.4; fps = 5; background = dark;
  }
  preview build_gif {
    kind = gif; mode = build; camera = perspective; elevation = 35; azimuth = 35; zoom = 1.18;
    size = (128, 96); duration = 0.6; fps = 5; background = dark;
  }
  preview uncut {
    camera = perspective; elevation = 58; azimuth = 35; zoom = 1.18;
    size = (128, 96); background = dark;
  }
  preview cutaway { sheet = cutaway; size = (256, 192); background = dark; }
}`;

const decodeGifFrames = (buf: Buffer): { width: number; height: number; rgba: Uint8Array }[] => {
  const width = buf.readUInt16LE(6);
  const height = buf.readUInt16LE(8);
  const packed = buf[10]!;
  let pos = 13;
  let gct: Buffer | null = null;
  if (packed & 0x80) {
    const size = 1 << ((packed & 7) + 1);
    gct = buf.subarray(pos, pos + size * 3);
    pos += size * 3;
  }
  const frames: { width: number; height: number; rgba: Uint8Array }[] = [];
  while (pos < buf.length) {
    const tag = buf[pos++]!;
    if (tag === 0x3b) break;
    if (tag === 0x21) {
      pos += 1;
      while (pos < buf.length && buf[pos] !== 0) pos += buf[pos]! + 1;
      pos += 1;
      continue;
    }
    if (tag !== 0x2c) throw new Error(`Unexpected GIF block 0x${tag.toString(16)}`);
    const [fx, fy, fw, fh] = [
      buf.readUInt16LE(pos),
      buf.readUInt16LE(pos + 2),
      buf.readUInt16LE(pos + 4),
      buf.readUInt16LE(pos + 6),
    ];
    const lp = buf[pos + 8]!;
    pos += 9;
    let ct = gct;
    if (lp & 0x80) {
      const size = 1 << ((lp & 7) + 1);
      ct = buf.subarray(pos, pos + size * 3);
      pos += size * 3;
    }
    assert.ok(ct, 'missing GIF color table');
    const minCode = buf[pos++]!;
    const chunks: Buffer[] = [];
    while (buf[pos] !== 0) {
      const n = buf[pos++]!;
      chunks.push(buf.subarray(pos, pos + n));
      pos += n;
    }
    pos += 1;
    const lzw = Buffer.concat(chunks);
    const clearCode = 1 << minCode;
    const eoiCode = clearCode + 1;
    let codeSize = minCode + 1;
    let bitPos = 0;
    const readCode = () => {
      let code = 0;
      for (let b = 0; b < codeSize; b += 1) {
        const byteIdx = bitPos >> 3;
        if (byteIdx < lzw.length) code |= ((lzw[byteIdx]! >> (bitPos & 7)) & 1) << b;
        bitPos += 1;
      }
      return code;
    };
    let dict: number[][] = [];
    const resetDict = () => {
      dict = Array.from({ length: clearCode }, (_, i) => [i]);
      dict.push([], []);
      codeSize = minCode + 1;
    };
    resetDict();
    const indices: number[] = [];
    let prev: number[] | null = null;
    while (true) {
      const code = readCode();
      if (code === clearCode) {
        resetDict();
        prev = null;
        continue;
      }
      if (code === eoiCode) break;
      const entry: number[] =
        code < dict.length
          ? dict[code]!
          : code === dict.length && prev
            ? [...prev, prev[0]!]
            : (() => {
                throw new Error(`Invalid GIF LZW code ${code}`);
              })();
      for (const px of entry) indices.push(px);
      if (prev && dict.length < 4096) {
        dict.push([...prev, entry[0]!]);
        if (dict.length === 1 << codeSize && codeSize < 12) codeSize += 1;
      }
      prev = entry;
    }
    const rgba = new Uint8Array(width * height * 4);
    for (let i = 0; i < indices.length; i += 1) {
      const c = indices[i]! * 3;
      const o = ((fy + Math.floor(i / fw)) * width + (fx + (i % fw))) * 4;
      rgba[o] = ct[c]!;
      rgba[o + 1] = ct[c + 1]!;
      rgba[o + 2] = ct[c + 2]!;
      rgba[o + 3] = 255;
    }
    frames.push({ width, height, rgba });
  }
  return frames;
};

const countCutawayColors = (
  rgba: Uint8Array,
  width: number,
  height: number,
  x0 = 0,
  x1 = width,
  y0 = 0,
  y1 = height,
) => {
  let gold = 0;
  let cyan = 0;
  let red = 0;
  let bg = 0;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const o = (y * width + x) * 4;
      const r = rgba[o]!;
      const g = rgba[o + 1]!;
      const b = rgba[o + 2]!;
      if (r > 35 && g > 25 && g > b + 15 && r > g && r - g < 28) gold += 1;
      else if (b > r + 20 && g > r + 15) cyan += 1;
      else if (r > g + 30 && r > b + 30) red += 1;
      else if (r < 48 && g < 48 && b < 60 && b >= r) bg += 1;
    }
  }
  return { gold, cyan, red, bg };
};

async function testCutawayCapCli() {
  const input = JSON.stringify({
    libraries: [{ name: 'std' }],
    source: CUT_CAP_SOURCE,
    name: 'cut_cap_stack.ashfox',
    files: {},
  });
  const [sliceRes, sliceGifRes, buildGifRes, uncutRes, sheetRes] = await Promise.all([
    runAsync(['render', '--input-json', '--view', 'slice'], { input }),
    runAsync(['render', '--input-json', '--view', 'slice_gif'], { input }),
    runAsync(['render', '--input-json', '--view', 'build_gif'], { input }),
    runAsync(['render', '--input-json', '--view', 'uncut'], { input }),
    runAsync(['render', '--input-json', '--view', 'cutaway'], { input }),
  ]);
  for (const [label, res] of [
    ['slice', sliceRes],
    ['slice_gif', sliceGifRes],
    ['build_gif', buildGifRes],
    ['uncut', uncutRes],
    ['cutaway', sheetRes],
  ] as const) {
    assert.equal(res.status, 0, `${label}: ${res.stderr.toString()}`);
    assert.equal(res.stderr.length, 0, `${label} stderr`);
  }
  assertPng(sliceRes.stdout, 128, 96);
  const still = decodePngBytesRgba(sliceRes.stdout)!;
  const stillCounts = countCutawayColors(still.rgba, still.width, still.height);
  assert.ok(stillCounts.gold > 3000, `slice gold cap missing: ${JSON.stringify(stillCounts)}`);
  assert.equal(stillCounts.cyan, 0, `slice geometry above N: ${JSON.stringify(stillCounts)}`);
  assert.ok(stillCounts.red > 50, `slice red base missing: ${JSON.stringify(stillCounts)}`);

  const sliceFrames = decodeGifFrames(sliceGifRes.stdout);
  assert.equal(sliceFrames.length, 2, 'slice_gif frame count');
  sliceFrames.forEach((frame, i) => {
    const counts = countCutawayColors(frame.rgba, frame.width, frame.height);
    assert.ok(counts.gold > 3000, `slice_gif[${i}] gold cap missing: ${JSON.stringify(counts)}`);
    assert.equal(counts.cyan, 0, `slice_gif[${i}] geometry above N: ${JSON.stringify(counts)}`);
  });

  const buildFrames = decodeGifFrames(buildGifRes.stdout);
  assert.equal(buildFrames.length, 3, 'build_gif frame count');
  const firstBuild = countCutawayColors(
    buildFrames[0]!.rgba,
    buildFrames[0]!.width,
    buildFrames[0]!.height,
  );
  const lastBuild = countCutawayColors(
    buildFrames[buildFrames.length - 1]!.rgba,
    buildFrames[buildFrames.length - 1]!.width,
    buildFrames[buildFrames.length - 1]!.height,
  );
  assert.ok(
    lastBuild.cyan > firstBuild.cyan + 500,
    `build_gif moving clip plane: ${JSON.stringify({ firstBuild, lastBuild })}`,
  );

  assertPng(uncutRes.stdout, 128, 96);
  const uncut = decodePngBytesRgba(uncutRes.stdout)!;
  const uncutCounts = countCutawayColors(uncut.rgba, uncut.width, uncut.height);
  assert.ok(uncutCounts.cyan > 3000, `uncut cyan missing: ${JSON.stringify(uncutCounts)}`);

  assertPng(sheetRes.stdout, 256, 192);
  const sheet = decodePngBytesRgba(sheetRes.stdout)!;
  const sheetCounts = countCutawayColors(sheet.rgba, sheet.width, sheet.height);
  assert.ok(sheetCounts.gold > 500, `cutaway sheet gold missing: ${JSON.stringify(sheetCounts)}`);
}

async function testCutawayCapObserver(browser: ChromeRenderer) {
  const prepared = prepare(
    sealObservation({
      libraries: [{ name: 'std' }],
      source: CUT_CAP_SOURCE,
      name: 'cut_cap_stack.ashfox',
    }),
  );
  assert.equal(prepared.product?.kind, 'structure');
  const s = prepared.product.structure;
  const fullGlb = buildStructureGlbBytes(s, { includeLods: false });
  const bakedSliceGlb = buildStructureGlbBytes(
    {
      ...s,
      bakedMesh: buildStructureBakedMesh(s, s.grid, s.lighting, s.customModels, {
        cutawayY: 4,
        blockSettings: s.blockSettings,
      }),
    },
    { includeLods: false },
  );
  const stillMedia = await renderMedia(prepared, 'slice', browser, new AbortController().signal);
  const gifMedia = await renderMedia(prepared, 'slice_gif', browser, new AbortController().signal);
  const stillImg = decodePngBytesRgba(stillMedia.bytes)!;
  const stillCounts = countCutawayColors(stillImg.rgba, stillImg.width, stillImg.height);
  assert.ok(stillCounts.gold > 3000, `observer still gold: ${JSON.stringify(stillCounts)}`);
  assert.equal(stillCounts.cyan, 0, `observer still cyan: ${JSON.stringify(stillCounts)}`);
  const gifFrames = decodeGifFrames(Buffer.from(gifMedia.bytes));
  assert.equal(gifFrames.length, 2, 'observer slice_gif frame count');
  gifFrames.forEach((f, i) => {
    const c = countCutawayColors(f.rgba, f.width, f.height);
    assert.ok(c.gold > 3000, `observer slice_gif[${i}] gold: ${JSON.stringify(c)}`);
    assert.equal(c.cyan, 0, `observer slice_gif[${i}] cyan: ${JSON.stringify(c)}`);
  });

  const { SDK_TEXT_LOADERS } = require('../../../../scripts/shared/sdkLibrary') as {
    readonly SDK_TEXT_LOADERS: BuildOptions['loader'];
  };
  const harnessBundle = (
    await esbuild({
      stdin: {
        contents: `
          export { buildStructureScene } from './packages/render-core/src/glbStruct';
          export { captureStructureObservation, captureStructureGif } from './packages/render-core/src/observation/structSheet';
        `,
        resolveDir: root,
        loader: 'ts',
      },
      bundle: true,
      platform: 'browser',
      format: 'iife',
      globalName: 'CutCapHarness',
      loader: SDK_TEXT_LOADERS,
      write: false,
    })
  ).outputFiles[0]!.text;
  const basePayload = projectStructurePayload(s, fullGlb);
  const lightPayload = projectStructurePayload(
    {
      ...s,
      playableMeta: {
        ...s.playableMeta,
        lights: [
          {
            id: 'low',
            color: '#ffd28a',
            intensity: 2,
            position: [0, 2, 0],
            radius: 6,
            kind: 'lantern',
          },
          {
            id: 'high',
            color: '#8ad2ff',
            intensity: 2,
            position: [0, 6, 0],
            radius: 6,
            kind: 'lantern',
          },
        ],
      },
    },
    fullGlb,
  );
  const { view: resolvedView } = resolveValidatedPreviewView(
    prepared.kind,
    prepared.declarations,
    'slice',
    false,
  );
  const view = {
    ...resolvedView,
    studio: {
      ...captureStudio(resolvedView, prepared.product.look),
      resolvedCamera: resolvedView.resolvedCamera,
    },
  };
  const gifView = { ...view, mode: 'turntable' as const, duration: 0.4, fps: 5 };
  const lowView = { ...view, cutaway: 2 };
  const uncutView = { ...view, cutaway: undefined };
  await browser.evaluate(
    `AshfoxObserver.load(JSON.parse(${JSON.stringify(encodeTransportJson({ structure: basePayload, studio: view.studio }))}))`,
  );
  const still = async (input: unknown) => {
    const count = await browser.evaluate(`AshfoxObserver.capture(${JSON.stringify(input)}, false)`);
    assert.ok(typeof count === 'number' && count > 1);
    for (let i = 1; i <= count; i++)
      assert.equal(await browser.evaluate(`AshfoxObserver.waitBatch(${i})`), i);
    return browser.evaluate('AshfoxObserver.readFrame()') as Promise<{
      mime: string;
      data: string;
    }>;
  };
  const browserRaw = {
    still: await still(view),
    gif: (await browser.evaluate(`AshfoxObserver.capture(${JSON.stringify(gifView)}, true)`)) as {
      mime: string;
      data: string;
    },
    low: await still(lowView),
    uncut: await still(uncutView),
  };
  await browser.evaluate(
    `AshfoxObserver.load(JSON.parse(${JSON.stringify(encodeTransportJson({ structure: { ...basePayload, glb: bakedSliceGlb, bakedCutawayY: 4 }, studio: view.studio }))}))`,
  );
  const bakedStill = await still(view);
  const browserBaked = (await browser.evaluate(`(async () => {
    const captureErr = async (v, gif = false) => {
      try { await AshfoxObserver.capture(v, gif); return null; }
      catch (e) { return String(e); }
    };
    return {
      mismatchHeight: await captureErr(${JSON.stringify(lowView)}),
      mismatchUncut: await captureErr(${JSON.stringify(uncutView)}),
      conflictExterior: await captureErr(${JSON.stringify({ ...view, sheet: 'exterior' })}),
      conflictCutaway: await captureErr(${JSON.stringify({ ...view, sheet: 'cutaway' })}),
      conflictBuildGif: await captureErr(${JSON.stringify({ ...view, mode: 'build' })}, true),
    };
  })()`)) as {
    mismatchHeight: string | null;
    mismatchUncut: string | null;
    conflictExterior: string | null;
    conflictCutaway: string | null;
    conflictBuildGif: string | null;
  };
  await withObserverBundle(harnessBundle, async (harness) => {
    const res = (await harness.evaluate(`(async () => {
      const payload = JSON.parse(${JSON.stringify(encodeTransportJson(basePayload))});
      const lightPayload = JSON.parse(${JSON.stringify(encodeTransportJson(lightPayload))});
      const bakedGlb = JSON.parse(${JSON.stringify(encodeTransportJson(bakedSliceGlb))});
      const view = ${JSON.stringify(view)};
      const inspectScene = async (opts) => {
        const h = await CutCapHarness.buildStructureScene(lightPayload, opts);
        let planeConstants = [];
        let lightYs = [];
        let hasDiorama = false;
        h.root.traverse((o) => {
          if (o.isPointLight) lightYs.push(o.position.y);
          if (o.name === 'ashfoxObservationDiorama') hasDiorama = true;
          if (o.isMesh) {
            const mats = Array.isArray(o.material) ? o.material : [o.material];
            for (const m of mats) {
              if (m?.clippingPlanes?.length) planeConstants.push(...m.clippingPlanes.map((p) => p.constant));
            }
          }
        });
        h.dispose();
        return { planeConstants: [...new Set(planeConstants)], lightYs: lightYs.sort(), hasDiorama };
      };
      const rawScene = await inspectScene({ clipY: 4 });
      const unlabelledScene = await inspectScene({ clipY: 4, glb: payload.glb });
      const bakedScene = await inspectScene({ clipY: 4, glb: bakedGlb, bakedCutawayY: 4 });
      const mismatchScene = await inspectScene({ clipY: 2, glb: bakedGlb, bakedCutawayY: 4 });
      const uncutScene = await inspectScene({});
      const captureStill = async (...args) => (await CutCapHarness.captureStructureObservation(...args)).finish();
      const controlStill = await captureStill(
        { ...payload, glb: bakedGlb, bakedCutawayY: 4 },
        view,
      );
      const rawStill = await captureStill(payload, view);
      const rawLowStill = await captureStill(
        payload,
        ${JSON.stringify(lowView)},
      );
      const rawGif = await CutCapHarness.captureStructureGif(payload, ${JSON.stringify(gifView)});
      const mixedSheet = await captureStill(
        {
          ...payload,
          cutSlices: [
            { label: 'RAW', cutY: 4 },
            { label: 'BAKED', cutY: 4, glb: bakedGlb, bakedCutawayY: 4 },
          ],
        },
        { ...view, width: 256, height: 96, cutaway: undefined, sheet: 'cutaway' },
      );
      const threeSliceSheet = await captureStill(
        {
          ...payload,
          cutSlices: [
            { label: 'S1', cutY: 3 },
            { label: 'S2', cutY: 4, glb: bakedGlb, bakedCutawayY: 4 },
            { label: 'ROOF', cutY: 8 },
          ],
        },
        { ...view, width: 256, height: 192, cutaway: undefined, sheet: 'cutaway' },
      );
      const exteriorSheet = await captureStill(payload, {
        ...view,
        width: 256,
        height: 288,
        cutaway: undefined,
        sheet: 'exterior',
        twilight: view.studio.look,
      });
      return {
        rawScene,
        unlabelledScene,
        bakedScene,
        mismatchScene,
        uncutScene,
        controlStill,
        rawStill,
        rawLowStill,
        rawGif,
        mixedSheet,
        threeSliceSheet,
        exteriorSheet,
      };
    })()`)) as {
      rawScene: { planeConstants: number[]; lightYs: number[]; hasDiorama: boolean };
      unlabelledScene: { planeConstants: number[]; lightYs: number[]; hasDiorama: boolean };
      bakedScene: { planeConstants: number[]; lightYs: number[]; hasDiorama: boolean };
      mismatchScene: { planeConstants: number[]; lightYs: number[]; hasDiorama: boolean };
      uncutScene: { planeConstants: number[]; lightYs: number[]; hasDiorama: boolean };
      controlStill: { mime: string; data: string };
      rawStill: { mime: string; data: string };
      rawLowStill: { mime: string; data: string };
      rawGif: { mime: string; data: string };
      mixedSheet: { mime: string; data: string };
      threeSliceSheet: { mime: string; data: string };
      exteriorSheet: { mime: string; data: string };
    };
    assert.deepEqual(res.rawScene.planeConstants, [3.95], 'raw scene clip plane');
    assert.deepEqual(res.rawScene.lightYs, [2], 'raw scene light filter');
    assert.equal(res.rawScene.hasDiorama, false, 'raw cut hides diorama base');
    assert.deepEqual(res.unlabelledScene.planeConstants, [3.95], 'unlabelled glb still clips');
    assert.deepEqual(res.bakedScene.planeConstants, [], 'baked scene has no clip plane');
    assert.deepEqual(res.bakedScene.lightYs, [2], 'baked scene light filter');
    assert.equal(res.bakedScene.hasDiorama, false, 'baked cut hides diorama base');
    assert.deepEqual(
      res.mismatchScene.planeConstants,
      [1.95],
      'mismatched bake falls back to raw clip plane',
    );
    assert.deepEqual(res.uncutScene.planeConstants, [], 'uncut scene has no clip plane');
    assert.deepEqual(res.uncutScene.lightYs, [2, 6], 'uncut scene keeps all lights');
    assert.equal(res.uncutScene.hasDiorama, true, 'uncut scene keeps diorama base');

    const controlImg = decodePngBytesRgba(Buffer.from(res.controlStill.data, 'base64'))!;
    assert.equal(
      Buffer.compare(stillImg.rgba, controlImg.rgba),
      0,
      'observer slice still must match single-cut control pixel-for-pixel',
    );
    const browserBakedImg = decodePngBytesRgba(Buffer.from(bakedStill.data, 'base64'))!;
    assert.equal(
      Buffer.compare(browserBakedImg.rgba, stillImg.rgba),
      0,
      'browser baked still must match CLI baked still pixel-for-pixel',
    );
    assert.match(browserBaked.mismatchHeight ?? '', /baked at cutaway 4/);
    assert.match(browserBaked.mismatchUncut ?? '', /baked at cutaway 4/);
    assert.match(browserBaked.conflictExterior ?? '', /sheet = "exterior" cannot specify cutaway/);
    assert.match(browserBaked.conflictCutaway ?? '', /sheet = "cutaway" cannot specify cutaway/);
    assert.match(
      browserBaked.conflictBuildGif ?? '',
      /kind = "gif" and mode = "build" cannot specify cutaway/,
    );

    const rawStillImg = decodePngBytesRgba(Buffer.from(res.rawStill.data, 'base64'))!;
    const rawStillCounts = countCutawayColors(
      rawStillImg.rgba,
      rawStillImg.width,
      rawStillImg.height,
    );
    assert.ok(
      rawStillCounts.gold < 200 && rawStillCounts.bg > stillCounts.bg + 4000,
      `raw fallback still must clip cap: ${JSON.stringify(rawStillCounts)}`,
    );
    const browserRawStillImg = decodePngBytesRgba(Buffer.from(browserRaw.still.data, 'base64'))!;
    assert.equal(
      Buffer.compare(browserRawStillImg.rgba, rawStillImg.rgba),
      0,
      'browser raw still must match direct raw control pixel-for-pixel',
    );
    const browserRawStillCounts = countCutawayColors(
      browserRawStillImg.rgba,
      browserRawStillImg.width,
      browserRawStillImg.height,
    );
    assert.equal(browserRawStillCounts.cyan, 0, 'browser raw still has no above-cut pixels');

    const rawLowImg = decodePngBytesRgba(Buffer.from(res.rawLowStill.data, 'base64'))!;
    const browserRawLowImg = decodePngBytesRgba(Buffer.from(browserRaw.low.data, 'base64'))!;
    assert.equal(
      Buffer.compare(browserRawLowImg.rgba, rawLowImg.rgba),
      0,
      'repeated browser raw capture at cutaway 2 must match direct raw control pixel-for-pixel',
    );
    const browserRawLowCounts = countCutawayColors(
      browserRawLowImg.rgba,
      browserRawLowImg.width,
      browserRawLowImg.height,
    );
    assert.equal(browserRawLowCounts.cyan, 0, 'browser raw cutaway 2 has no above-cut pixels');
    assert.ok(
      browserRawLowCounts.bg > browserRawStillCounts.bg,
      `cutaway 2 must expose more background than cutaway 4: ${JSON.stringify({ browserRawLowCounts, browserRawStillCounts })}`,
    );

    const browserRawUncutImg = decodePngBytesRgba(Buffer.from(browserRaw.uncut.data, 'base64'))!;
    const browserRawUncutCounts = countCutawayColors(
      browserRawUncutImg.rgba,
      browserRawUncutImg.width,
      browserRawUncutImg.height,
    );
    assert.ok(
      browserRawUncutCounts.cyan > 3000,
      `browser raw uncut control must keep above-cut cyan: ${JSON.stringify(browserRawUncutCounts)}`,
    );

    const rawGifFrames = decodeGifFrames(Buffer.from(res.rawGif.data, 'base64'));
    const browserRawGifFrames = decodeGifFrames(Buffer.from(browserRaw.gif.data, 'base64'));
    assert.equal(rawGifFrames.length, 2);
    assert.equal(browserRawGifFrames.length, 2);
    for (let i = 0; i < rawGifFrames.length; i += 1) {
      const f = rawGifFrames[i]!;
      const bf = browserRawGifFrames[i]!;
      assert.equal(
        Buffer.compare(bf.rgba, f.rgba),
        0,
        `browser raw gif frame ${i} must match direct raw control pixel-for-pixel`,
      );
      const c = countCutawayColors(bf.rgba, bf.width, bf.height);
      assert.ok(
        c.gold < 200 && c.cyan === 0,
        `browser raw gif[${i}] must clip: ${JSON.stringify(c)}`,
      );
    }
    const mixedImg = decodePngBytesRgba(Buffer.from(res.mixedSheet.data, 'base64'))!;
    const rawHalf = countCutawayColors(mixedImg.rgba, mixedImg.width, mixedImg.height, 0, 128);
    const bakedHalf = countCutawayColors(mixedImg.rgba, mixedImg.width, mixedImg.height, 128, 256);
    assert.ok(
      rawHalf.gold < 200 && bakedHalf.gold > 2500,
      `scene cache isolation failed: ${JSON.stringify({ rawHalf, bakedHalf })}`,
    );
    const threeImg = decodePngBytesRgba(Buffer.from(res.threeSliceSheet.data, 'base64'))!;
    const slice2Tile = countCutawayColors(
      threeImg.rgba,
      threeImg.width,
      threeImg.height,
      128,
      256,
      0,
      96,
    );
    const overviewTile = countCutawayColors(
      threeImg.rgba,
      threeImg.width,
      threeImg.height,
      128,
      256,
      96,
      192,
    );
    assert.ok(
      slice2Tile.gold > 2500 && slice2Tile.cyan === 0 && overviewTile.cyan > 500,
      `three-slice cutaway + overview failed: ${JSON.stringify({ slice2Tile, overviewTile })}`,
    );
    const extBytes = Buffer.from(res.exteriorSheet.data, 'base64');
    assertPng(extBytes, 256, 288);
    assert.ok(
      countChromaticPixels(extBytes, 35) > 2000,
      'exterior sheet must render chromatic structure pixels',
    );
  });
}

async function testModelSheetEncodes(browser: ChromeRenderer) {
  const prepared = prepare(sealObservation({ source: inlineBoxSource, name: 'box_demo.ashfox' }));
  assert.ok(prepared.document && prepared.product?.kind === 'model');
  await browser.evaluate(
    `AshfoxObserver.load(${encodeTransportJson({ document: prepared.document, studio: captureStudio(DEFAULT_VIEW, prepared.product.look) })})`,
  );
  for (const sheet of ['flipbook', 'turnaround', 'inspect'] as const) {
    const view = {
      ...DEFAULT_VIEW,
      width: 128,
      height: 96,
      clip: 'idle',
      sheet,
    };
    const reply = (await browser.evaluate(`(async () => {
      const p = HTMLCanvasElement.prototype, toDataURL = p.toDataURL, getContext = p.getContext, pngSizes = [], contexts = new Set();
      p.getContext = function (t, ...o) { const c = getContext.call(this, t, ...o); if (t === 'webgl2' && c) contexts.add(c); return c; };
      p.toDataURL = function (t, ...o) { const d = toDataURL.call(this, t, ...o); if (d.startsWith('data:image/png;')) pngSizes.push([this.width, this.height]); return d; };
      try { const media = await AshfoxObserver.capture(${JSON.stringify(view)}, false); return { ...media, pngSizes, contexts: contexts.size }; }
      finally { p.getContext = getContext; p.toDataURL = toDataURL; }
    })()`)) as {
      mime: string;
      data: string;
      pngSizes: number[][];
      contexts: number;
    };
    assert.equal(reply.contexts, sheet === 'flipbook' ? 1 : 0);
    assert.deepEqual(reply.pngSizes, [[view.width, view.height]], sheet);
    assert.equal(reply.mime, 'image/png');
    assertPng(Buffer.from(reply.data, 'base64'), view.width, view.height);
  }
}

async function testCliGroup() {
  const probe = path.join(temp, 'box_demo.ashfox');
  fs.writeFileSync(
    probe,
    inlineBoxSource
      .replace('resource Rig', 'resource Pin : socket_contract {} resource Rig')
      .replace(
        'joint root',
        'socket tip : Pin { joint = root; capacity = one; frame { at = (1u, 4u, 0u); x_axis = (1,0,0); y_axis = (0,1,0); z_axis = (0,0,1); } } joint root',
      )
      .replace('(-4u, 0u, -4u)', '(-2u, 0u, -2u)')
      .replace('(8u, 8u, 8u)', '(4u, 8u, 4u)')
      .replace(
        'settings {',
        'hitzone ball { bone = root; shape = sphere; } hitzone bar { bone = root; shape = capsule; } hitzone block { bone = root; shape = box; } settings {',
      ),
  );
  const bake =
    '--clip idle --rate 10 --ticks 0,50 --camera 0,0 --directions 8 --scale 2 --canvas 20,32 --anchor 10,24 --palette #081222,#485572,#9199bc,#fff8cf --output probe';
  const result = await runAsync(['bake', probe, ...bake.split(' ')]);
  assert.equal(result.status, 0, result.stderr.toString());
  const atlas = JSON.parse(
    fs.readFileSync(path.join(temp, 'probe/game-assets/sprites/atlas.json'), 'utf8'),
  );
  for (let d = 0; d < 8; d++) {
    const frames = atlas.clips['box_demo#idle.' + d].frames;
    for (const [i, { frame, duration }] of frames.entries()) {
      const { hitboxes, pivot, sockets } = atlas.sprites[frame];
      const hurt = { kind: 'hurt', x: 6, y: 8, w: 8, h: 16 };
      assert.deepEqual(hitboxes, [
        { ...hurt, x: 2, w: 16 },
        hurt,
        d % 2 ? { ...hurt, x: 4, w: 12 } : hurt,
      ]);
      assert.deepEqual(pivot, { x: 10, y: 24 });
      assert.equal(duration, 50);
      if (!d) assert.ok(Math.abs(sockets.tip.x - (i ? 8 : 12)) < 1e-6);
    }
  }
  const clipped = await runAsync([
    'bake',
    probe,
    ...bake.replace('10,24', '7,24').replace('probe', 'clipped').split(' '),
  ]);
  assert.notEqual(clipped.status, 0);
  assert.match(clipped.stderr.toString(), /Clipped/);
  assert.ok(!fs.existsSync(path.join(temp, 'clipped')));
  fs.rmSync(probe);
  fs.rmSync(path.join(temp, 'probe'), { recursive: true });
  const retired = [
    ['render', heron, '--camera', 'left'],
    ['render', heron, '--gif'],
    ['render', dial, '--scale', '12'],
    ['render', pavilion, '--cutaway', '4'],
    ['render', '--stdin', '--input-format', 'png'],
    ['render', 'fake.png'],
    ['render', dial, '--view', 'nonexistent'],
  ];
  const [gifRes, smokeRes, geckoRes, pavilionRes, pavilionCutRes, retiredRes, badClip, noBrowser] =
    await Promise.all([
      runAsync(['render', '--input-json', '--view', 'v'], {
        input: boxInputJson(
          'kind = gif; mode = turntable; size = (64, 64); duration = 0.5; fps = 2;',
        ),
      }),
      runAsync(['render', '--input-json', '--view', 'v'], {
        input: boxInputJson('camera = left; size = (160, 128); background = checker;'),
      }),
      runAsync(['render', gecko]),
      runAsync(['render', pavilion]),
      runAsync(['render', pavilion, '--view', 'cutaway']),
      Promise.all(retired.map((args) => runAsync(args))),
      runAsync(['render', '--input-json', '--view', 'v'], {
        input: boxInputJson('clip = "nonexistent";'),
      }),
      runAsync(['render', heron], {
        env: { ...process.env, ASHFOX_CHROME_PATH: '/not/a/browser' },
      }),
    ]);
  assert.equal(gifRes.status, 0, gifRes.stderr.toString());
  assert.equal(gifRes.stderr.length, 0);
  assert.match(gifRes.stdout.subarray(0, 6).toString(), /^GIF8[79]a$/);
  assert.deepEqual([gifRes.stdout.readUInt16LE(6), gifRes.stdout.readUInt16LE(8)], [64, 64]);

  assert.equal(smokeRes.status, 0, smokeRes.stderr.toString());
  assert.equal(smokeRes.stderr.length, 0);
  assertPng(smokeRes.stdout, 160, 128);
  const checker = decodePngBytesRgba(smokeRes.stdout);
  assert.ok(checker && countChromaticPixels(smokeRes.stdout, 35) > 200);
  assert.deepEqual(
    [Array.from(checker.rgba.slice(0, 4)), Array.from(checker.rgba.slice(64, 68))],
    [
      [222, 222, 222, 255],
      [188, 188, 188, 255],
    ],
  );
  assert.equal(geckoRes.status, 0, geckoRes.stderr.toString());
  assert.ok(countChromaticPixels(geckoRes.stdout, 40) > 1000);
  assert.equal(pavilionRes.status, 0, pavilionRes.stderr.toString());
  assert.ok(countChromaticPixels(pavilionRes.stdout, 40) > 2000);
  assert.equal(pavilionCutRes.status, 0, pavilionCutRes.stderr.toString());
  assert.equal(pavilionCutRes.stderr.length, 0);
  assert.ok(countChromaticPixels(pavilionCutRes.stdout, 40) > 2000);
  retiredRes.forEach((r, i) => assert.equal(r.status, 2, retired[i]!.join(' ')));
  assert.ok(
    badClip.status !== 0 &&
      badClip.stdout.length === 0 &&
      noBrowser.status !== 0 &&
      noBrowser.stdout.length === 0,
  );

  const longRender = spawn(process.execPath, [cli, 'render', '--input-json', '--view', 'v'], {
    cwd: temp,
    stdio: ['pipe', 'ignore', 'pipe'],
  });
  longRender.stdin.end(boxInputJson('kind = gif; clip = "idle"; duration = 10; fps = 30;'));
  await new Promise((r) => setTimeout(r, 150));
  longRender.kill('SIGINT');
  assert.notEqual(await new Promise<number | null>((r) => longRender.once('exit', r)), 0);
  assert.deepEqual(fs.readdirSync(temp), []);
  await testCutawayCapCli();
  const options =
    '--clip climb --rate 10 --ticks 0,5 --camera 180,15 --directions 4 --scale 1 --canvas 96,96 --anchor 48,64 --palette #081222,#485572,#9199bc,#fff8cf --output atlas';
  const baked = await runAsync(['bake', gecko, ...options.split(' '), '--sprite', dial]);
  assert.equal(baked.status, 0, baked.stderr.toString());
  const file = path.join(temp, 'atlas/game-assets/sprites/atlas.json');
  const { sprites, clips } = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(sprites.wayfinder_dial);
  assert.deepEqual(sprites[clips['climbing_gecko#climb.3'].frames[1].frame].pivot, {
    x: 48,
    y: 64,
  });
}

// Cascaded shadows and the enclosed rig share a page: neither order may change a frame.
const CAPTURE_ORDER = `
import * as THREE from 'three';
import { createStudioEnvironment } from './packages/render-core/src/viewportEnvironment';
export async function run({ look, order }) {
  const renderer = new THREE.WebGLRenderer({ preserveDrawingBuffer: true });
  renderer.setSize(96, 64, false);
  const shot = (enclosed, probes = true) => {
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(40, 1.5, 0.1, 50);
    camera.position.set(-2, 1.5, 3);
    camera.lookAt(0, 0, 0);
    const options = { look, quality: 'high', backdrop: 'sky', enclosed };
    const studio = createStudioEnvironment(renderer, scene, camera, options);
    const root = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial());
    scene.add(root);
    studio.prepare(root);
    studio.render(camera);
    if (!probes) {
      scene.children.find((child) => child.isLightProbeGrid).visible = false;
      studio.render(camera);
    }
    const frame = renderer.domElement.toDataURL();
    studio.dispose();
    return frame;
  };
  const frames = order.map((enclosed) => shot(enclosed));
  const bare = shot(true, false);
  const warm = renderer.info.programs.length;
  order.forEach((enclosed) => shot(enclosed));
  return { frames, bare, programs: [warm, renderer.info.programs.length] };
}
`;

async function testCaptureOrder() {
  const look = presetLook('sunlit_voxel');
  const shoot = (order: boolean[]) =>
    chrome.runBrowserModule<{ frames: string[]; bare: string; programs: number[] }, object>(
      CAPTURE_ORDER,
      { look, order },
      root,
    );
  try {
    const first = await shoot([true, false]);
    const second = await shoot([false, true]);
    assert.equal(second.frames[1], first.frames[0], 'enclosed frame after cascades');
    assert.equal(first.frames[1], second.frames[0], 'cascaded frame after an enclosed capture');
    assert.notEqual(first.bare, first.frames[0], 'probes light the enclosed frame');
    assert.equal(first.programs[1], first.programs[0], 'warm programs are reused');
  } finally {
    await chrome.closeSharedChrome();
  }
}

const CAPTURE_GROUP_FILES = require('./captureGroups.json') as Readonly<Record<string, string>>;
const CAPTURE_GROUPS = Object.entries(CAPTURE_GROUP_FILES)
  .filter(([, file]) => file === path.basename(__filename))
  .map(([g]) => g);
const armorTools = { runAsync, png: assertPng, countChromaticPixels };
const GROUP_TESTS: Readonly<Record<string, () => Promise<void>>> = {
  cli: async () => {
    await checkStalledCommand();
    await testCliGroup();
  },
  knight: () => testKnightArmorCapture(armorTools),
  'knight-flipbook': () => testKnightFlipbookCapture(armorTools),
  horse: () => testBardingArmorCapture(armorTools),
  'horse-flipbook': () => testBardingFlipbookCapture(armorTools),
  'world-harbor': testWorldHarbor,
  'model-sheet-encodes': async () => {
    await testCaptureOrder();
    await withObserver(async (b) => {
      await testModelSheetEncodes(b);
      await testCutawayCapObserver(b);
      await testStudioLooks(root, b);
    });
  },
};

async function main() {
  assert.deepEqual(
    [...CAPTURE_GROUPS].sort(),
    Object.keys(GROUP_TESTS).sort(),
    'captureGroups.json',
  );
  const requested = process.env.ASHFOX_CAPTURE_GROUP;
  const groups = !requested
    ? CAPTURE_GROUPS
    : CAPTURE_GROUPS.includes(requested)
      ? [requested]
      : (() => {
          throw new Error(`Unknown ASHFOX_CAPTURE_GROUP "${requested}"`);
        })();
  for (const group of groups) await GROUP_TESTS[group]!();
  console.log(`capture groups passed: ${groups.join(', ')}`);
}

main()
  .finally(() => fs.rmSync(temp, { recursive: true, force: true }))
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
