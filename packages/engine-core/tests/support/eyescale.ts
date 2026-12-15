import { checkExpressions } from './eyeexpressions';
import * as sceneIndex from '../../src/compiler/program/asset/sceneIndex';
import assert from 'node:assert/strict';
import { compile, source, expressionSource } from './eyeprobe';
import { createGltfMaterial } from '../../src/export/targets/gltf/material/material';

import { indexBodyTones } from '../../src/audit/model/eyeTones';
import { createEyeProfiles, findNeonEyeSlots } from '../../src/audit/model/eyeAudit';
import { analyzeSceneGeometry } from '../../src/audit/model/geometry';
import { indexStamps } from '../../src/audit/model/eyeStamps';
import { eyeFailure, createEyeFindings } from '../../src/audit/model/eyeEvidence';
import type { CompiledModel } from '../../src/model/compiled';
import * as raster from '../../src/textures/textureRecipe/raster';

const hostile = (n: number, ties = false) => {
  const ranks: number[] = [];
  for (let size = 1; size <= n; size++) ranks.splice(Math.floor(size / 2), 0, size);
  let reads = 0;
  const tones = ranks.map((rank) => ({
    l: 0,
    c: 0,
    get h() {
      reads++;
      return ties ? (rank % 2 ? 359 : 240) : (rank * 120) / n + 239;
    },
  }));
  const match = indexBodyTones(tones);
  const work = reads;
  for (const h of [0, 24, 24.001, 90, 214, 215, 359])
    for (const l of [0.1, 0.10001])
      for (const c of [0.04, 0.04001]) {
        const expected = tones.some((t) => {
          const d = Math.abs(t.h - h);
          return l <= 0.1 && c <= 0.04 && Math.min(d, 360 - d) <= 25;
        });
        assert.equal(match({ l, c, h }), expected);
      }
  return work;
};

const siblings = (model: CompiledModel, n: number) => {
  const scene = analyzeSceneGeometry(model.scene, model.textures);
  const box = scene.obbs.find((b) => b.nodeId === 'c/a/alpha')!;
  let reads = 0;
  const boneParents = new Map<string, string | null>();
  const obbs = Array.from({ length: n }, (_, i) => {
    const id = String(i);
    boneParents.set(id, 'root');
    return {
      ...box,
      get parentId() {
        reads++;
        return id;
      },
    };
  });
  const profiles = createEyeProfiles(model, { ...scene, obbs, boneParents });
  for (let i = 0; i < n; i++)
    assert.notEqual(profiles.profileFor({ ...box, parentId: String(i) }).bodyL, 0.55);
  return reads;
};

export const emptyCharts = (model: CompiledModel, n: number) => {
  const geometry = analyzeSceneGeometry(model.scene, model.textures);
  const north = geometry.enabledFaces.find(
    (f) => f.nodeId === 'c/a/alpha' && f.direction === 'north',
  )!;
  const first = model.faceRig!.eyes[0]!;
  let reads = 0,
    calls = 0;
  const eyes = Array.from({ length: n }, (_, i) => ({
    ...first,
    bounds: new Proxy([2 * i, 0, 2 * i + 2, 2] as const, {
      get(target, key) {
        if (key === '0') reads++;
        return Reflect.get(target, key);
      },
    }),
    pixels: i % 2 ? [2 * i + 1] : [],
  }));
  const enabledFaces = eyes.map((_, i) => ({
    ...north,
    face: { ...north.face, uv: [2 * i, 0, 2 * i + 1, 1] as const },
  }));
  const scene = { ...geometry, enabledFaces };
  const texture = model.textures[first.textureId]!;
  const test = {
    ...model,
    faceRig: { ...model.faceRig!, eyes },
    textures: { [texture.id]: { ...texture, width: n * 2 } },
  };
  const original = raster.rasterizeTextureSpec;
  try {
    Object.assign(raster, {
      rasterizeTextureSpec() {
        calls++;
      },
    });
    assert.ok(
      eyeFailure(test, { scene, profile: 'creature', findings: createEyeFindings(test, scene) }),
    );
  } finally {
    Object.assign(raster, { rasterizeTextureSpec: original });
  }
  return { reads, calls };
};
const checkCovers = () => {
  for (const mode of ['default', 'emissive']) {
    const covered = source
      .replace(/chart bead .*/g, '')
      .replace(
        'component C {',
        `
 resource Shield : surface_contract { material = opaque; chart bead { layout = box; coverage = opaque; } }
 surface shell: Shield {
 material = opaque;
 texture panel { density = 2; ${mode === 'emissive' ? 'render_mode = emissive;' : ''} background = bg; background_alpha = 255;
 palette { bg = #151921; dark = ramp(#233140, cool); }
 chart bead { layout = box; fill = dark; } }
 }
 component C { requires surface shield: Shield;`,
      )
      .replace('paint = coat;', 'paint = coat; shield = shell;')
      .replace(
        /cube beta .*}/,
        'cube cover { origin = (-3u,0u,-6u); size = (6u,6u,1u); surface = shield.bead; }',
      );
    const clear = compile(covered.replace('(-3u,0u,-6u)', '(7u,0u,-6u)'));
    assert.ok(clear.ok, JSON.stringify(clear.ok ? null : clear.diagnostics));
    const product = clear.products[0]!;
    assert.ok(product.kind === 'model');
    assert.equal(eyeFailure(product.model), undefined);
    const cube = product.model.scene.nodes['c/a/cover'];
    assert.ok(cube?.kind === 'cube');
    const texture = product.model.textures[cube.faces.north.textureId!]!;
    assert.equal(texture.renderMode, mode);
    const material = createGltfMaterial(texture, 0, false, false);
    assert.equal(material.alphaMode ?? 'OPAQUE', 'OPAQUE');
    assert.equal(!!material.emissiveFactor, mode === 'emissive');
    const result = compile(covered);
    assert.ok(
      !result.ok && result.diagnostics.some((d) => d.code === 'asset.missing-visible-eyes'),
      JSON.stringify(result.ok ? 'visible' : result.diagnostics),
    );
  }
};

const sparseCharts = (model: CompiledModel) => {
  const stamp = model.faceRig!.eyes[0]!;
  const id = stamp.textureId;
  const size = 4096;
  const pixels = [size * size - 1, 0, size + 1, 1, size + 1, size - 1, size * 2 + 2];
  const first = { ...stamp, bounds: [0, 0, size, size] as const, pixels };
  const others = Array.from({ length: 32 }, (_, i) => ({
    ...first,
    bounds: [0, 0, size + i, size + i] as const,
    pixels: [i + 3],
  }));
  const lookup = (list: NonNullable<CompiledModel['faceRig']>['eyes']) =>
    indexStamps({
      ...model,
      textures: { [id]: { ...model.textures[id]!, width: size, height: size } },
      faceRig: { ...model.faceRig!, eyes: list },
    });
  const select = lookup([first, ...others]);
  assert.deepEqual(select(id, 0, 0, size, size)?.pixels(), [
    0,
    1,
    size - 1,
    size + 1,
    size * 2 + 2,
    size * size - 1,
  ]);
  for (const [x, y, w, h] of [
    [0, 0, 3, 3],
    [1, 1, 1, 1],
    [2, 1, 1, 1],
    [size - 2, size - 2, 2, 2],
  ] as const) {
    const dense: number[] = [];
    for (let row = y; row < y + h; row++)
      for (let col = x; col < x + w; col++) {
        const i = row * size + col;
        if (pixels.includes(i)) dense.push(i);
      }
    assert.deepEqual(select(id, x, y, w, h)?.pixels(), dense);
  }
  assert.deepEqual(
    lookup([{ ...first, pixels: [] }, ...others])(id, 0, 0, size, size)?.pixels(),
    [],
  );
};

const nestedDiagnostics = () => {
  const result = compile(expressionSource(0, 'mirror = x;'));
  assert.ok(result.ok);
  const product = result.products[0]!;
  assert.ok(product.kind === 'model');
  const model = product.model;
  const scene = analyzeSceneGeometry(model.scene, model.textures);
  checkExpressions(model, scene);
  const slot = scene.obbs.find((o) => o.isExpression)!;
  const plane = model.scene.nodes[slot.nodeId]!;
  assert.ok(plane.kind === 'plane');
  const id = plane.faces.front.textureId!;
  const tex = model.textures[id]!;
  const uv = plane.faces.front.uv!;
  const details = tex.raster!.canvasDetails.map((d) =>
    d.x >= Math.min(uv[0], uv[2]) &&
    d.y >= Math.min(uv[1], uv[3]) &&
    d.x < Math.max(uv[0], uv[2]) &&
    d.y < Math.max(uv[1], uv[3])
      ? { ...d, color: '#00ff00' }
      : d,
  );
  const neon = {
    ...model,
    textures: {
      ...model.textures,
      [id]: { ...tex, raster: { ...tex.raster!, canvasDetails: details } },
    },
  };
  const diagnostics = (geometry: typeof scene) =>
    findNeonEyeSlots(neon, createEyeProfiles(neon, geometry));
  const expected = diagnostics(scene);
  assert.equal(expected.length, 1);
  const nested = {
    ...scene,
    boneParents: new Map([['child', slot.parentId]]),
    obbs: scene.obbs.map((o) => (o.isPlane ? o : { ...o, parentId: 'child' })),
  };
  assert.deepEqual(diagnostics(nested), expected);
};

export const checkScale = (model: CompiledModel) => {
  hostile(64, true);
  assert.ok(hostile(2048) < 3 * hostile(1024));
  assert.ok(siblings(model, 512) < 3 * siblings(model, 256));
  sparseCharts(model);
  denseCharts(model, 64);
  denseCharts(model, 128);
  deferredEvidence(model);
  checkCovers();
  nestedDiagnostics();
};

const denseCharts = (model: CompiledModel, n: number) => {
  const scene = analyzeSceneGeometry(model.scene, model.textures);
  const south = scene.enabledFaces.find(
    (f) => f.nodeId === 'c/a/alpha' && f.direction === 'south',
  )!;
  const stamp = model.faceRig!.eyes[0]!;
  const id = stamp.textureId;
  let reads = 0;
  const pixels = new Proxy(
    Array.from({ length: n * 8 }, (_, i) => i),
    {
      get(target, key) {
        if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
        return Reflect.get(target, key);
      },
    },
  );
  const bounds = [0, 0, n, 8] as const;
  const sample = {
    ...model,
    textures: { [id]: { ...model.textures[id]!, width: n, height: 8 } },
    faceRig: { ...model.faceRig!, eyes: [{ ...stamp, bounds, pixels }] },
  };
  const enabledFaces = Array.from({ length: n }, () => ({
    ...south,
    face: { ...south.face, uv: bounds },
  }));
  const geometry = { ...scene, enabledFaces };
  const findings = createEyeFindings(sample, geometry);
  assert.ok(eyeFailure(sample, { scene: geometry, profile: 'creature', findings }));
  assert.equal(reads, 0);
  for (let i = 0; i < n; i++) assert.equal(findings.stamps(id, 0, 0, n, 8)!.pixels(), pixels);
  assert.ok(reads <= 2 * pixels.length);
  reads = 0;
  assert.deepEqual(findings.stamps(id, n - 1, 6, 1, 2)!.pixels(), [7 * n - 1, 8 * n - 1]);
  assert.ok(reads < 80);
};

// Exercise actual composed plans against independent admission failures.
const deferredEvidence = (model: CompiledModel) => {
  const original = sceneIndex.finalizeCompiledModel;
  let reads = 0;
  let captured: Parameters<typeof original> | undefined;
  const probe = (...args: Parameters<typeof original>) => {
    captured = args;
    return original(...args);
  };
  try {
    Object.assign(sceneIndex, { finalizeCompiledModel: probe });
    assert.ok(compile(source).ok);
  } finally {
    Object.assign(sceneIndex, { finalizeCompiledModel: original });
  }
  assert.ok(captured);
  const args: Parameters<typeof original> = captured;
  const plans = args[5].map((plan) => ({
    ...plan,
    charts: Object.fromEntries(
      Object.entries(plan.charts).map(([id, chart]) => {
        const source = chart.eyePixels;
        if (!source) return [id, chart];
        return [
          id,
          {
            ...chart,
            *eyePixels() {
              for (const i of source()) {
                reads++;
                yield i;
              }
            },
          },
        ];
      }),
    ),
  }));
  args[5] = plans;
  const invalid = [...args] as Parameters<typeof original>;
  invalid[3] = [];
  const failure = original(...invalid);
  assert.ok(!failure.ok);
  assert.equal(failure.diagnostics[0]!.code, 'asset.canonical-roots');
  assert.equal(failure.diagnostics[0]!.source?.path, args[7].path);
  invalid[5] = [...plans, ...plans];
  const duplicate = original(...invalid);
  assert.ok(!duplicate.ok);
  assert.equal(duplicate.diagnostics[0]!.code, 'asset.canonical-texture-duplicate');
  assert.equal(reads, 0);
  const result = original(...args);
  assert.ok(result.ok);
  assert.deepEqual(result.model.faceRig, model.faceRig);
  assert.equal(reads, model.faceRig!.eyes[0]!.pixels.length);
  assert.ok(reads > 0);
};
