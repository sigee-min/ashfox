import { indexEyeOwners } from '../../src/audit/model/eyeOwners';
import { indexBodyTones } from '../../src/audit/model/eyeTones';
import { hexToOklch } from '../../src/textures/oklch';
import assert from 'node:assert/strict';
import { indexEyeBounds } from '../../src/audit/model/eyeBounds';
import { surfaceBlocker } from '../../src/audit/model/eyeSurface';
import { visibleTexel, indexEyeScene } from '../../src/audit/model/eyeVisibility';
import { sealCanonicalRgba } from '../../src/textures/textureRecipe/raster';
import * as expr from '../../src/audit/model/exprAudit';
import * as eye from '../../src/audit/model/eyeAudit';
import { analyzeSceneGeometry } from '../../src/audit/model/geometry';
import { eyeFailure, createEyeFindings } from '../../src/audit/model/eyeEvidence';
import type { CompiledModel } from '../../src/model/compiled';
import type { CubeNode } from '../../src/model/scene';
import { compileDirectoryWorkspace } from './camera';

const config = JSON.stringify({
  format: 'ashfox-workspace',
  version: 1,
  name: 'eyes',
  packages: [
    {
      name: 'eyes',
      root: 'assets/models',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        dependencies: [],
        entries: [{ name: 'main', path: 'main.ashfox' }],
        modules: [],
      },
    },
  ],
  include: ['assets/**/*.ashfox'],
  ignore: [],
  build: { directory: 'dist/build' },
  exports: [],
});
export const compile = (source: string) =>
  compileDirectoryWorkspace(config, [{ path: 'assets/models/main.ashfox', source }]);
export const source = `ashfox 1
model main {
  resource R : rig_contract { joint a { parent = none; role = root; channels = rotation; } }
  skeleton S : R { bind a { parent_origin = (0u,0u,0u); } }
  resource Skin : surface_contract {
    material = opaque;
    chart stone { layout = box; coverage = opaque; }
    chart bead { layout = box; coverage = opaque; }
  }
  surface coat: Skin {
    material = opaque;
    texture atlas {
      density = 2; background = bg; background_alpha = 255;
      palette { bg = #151921; pale = ramp(#cebc98, warm); dark = ramp(#233140, cool); }
      stamp marks {
        size = (8px,4px);
        rect ring { x = 0px; y = 0px; width = 3px; height = 4px; mirror = x; fill = dark; }
        rect core { x = 1px; y = 1px; width = 1px; height = 2px; mirror = x; fill = pale; }
      }
      chart stone { layout = box; fill = pale; face north { stamp marks { at = (2px,4px); face_role = eye; protect = true; } } }
      chart bead { layout = box; fill = dark; }
    }
  }
  component C {
    requires rig sk: R;
    requires surface paint: Skin;
    bind bone a to sk.a;
    geometry { bone a {
      cube alpha { origin = (-3u,0u,-3u); size = (6u,6u,6u); surface = paint.stone; }
      cube beta { origin = (-2u,1u,-4u); size = (1u,1u,1u); mirror_x = gamma; surface = paint.bead; }
    } }
  }
  settings { density = 16; forward = north; profile = creature; }
  skeleton = S;
  use c : C { sk = R; paint = coat; }
}`;
export const visor = (mask: string) =>
  source
    .replaceAll('material = opaque;', 'material = cutout;')
    .replace('background_alpha = 255', 'background_alpha = 0')
    .replace(
      'chart bead { layout = box; coverage',
      'chart shield { layout = flat; coverage = binary; } chart bead { layout = box; coverage',
    )
    .replace(
      'chart bead { layout = box; fill',
      `chart shield { layout = flat; mask { ${mask} } fill = dark; } chart bead { layout = box; fill`,
    )
    .replace(
      'cube alpha',
      `plane visor { origin = (3u,0u,-5u); size = (6u,6u); u_axis = (-1u,0u,0u); v_axis = (0u,1u,0u); surface = paint.shield; }
  cube alpha`,
    );
export const expressionSource = (x: number, mirror: string) =>
  source
    .replace('role = root', 'role = head')
    .replaceAll('material = opaque;', 'material = cutout;')
    .replace('background_alpha = 255', 'background_alpha = 0')
    .replace('size = (8px,4px)', 'size = (12px,4px)')
    .replace(/face north { stamp marks .*} }/, '}')
    .replace(
      'chart bead { layout = box; coverage = opaque;',
      'chart eyes { layout = flat; coverage = binary;',
    )
    .replace(
      'chart bead { layout = box; fill = dark; }',
      `chart eyes { layout = flat;
        mask { rect iris { x = ${x}px; y = 2px; width = 2px; height = 2px; ${mirror} } }
        fill = dark; stamp marks { at = (0px,4px); }
      }`,
    )
    .replace(
      /cube beta .*}/,
      `expression_slot eyes {
        origin = (3u,0u,-3u); size = (6u,6u);
        u_axis = (-1u,0u,0u); v_axis = (0u,1u,0u); neutral = paint.eyes;
      }`,
    );

export const animated = (model: CompiledModel): CompiledModel => {
  const root = Object.values(model.scene.nodes).find((n) => n.kind === 'bone')!;
  const nodes = {
    ...model.scene.nodes,
    b: { ...root, id: 'b', parentId: root.id },
    c: { ...root, id: 'c', parentId: 'b' },
  };
  return {
    ...model,
    profile: undefined,
    scene: { ...model.scene, nodes },
    animations: {
      idle: {
        id: 'idle',
        name: 'idle',
        durationSeconds: 1,
        fps: 24,
        loop: 'loop',
        channels: {},
        triggers: {},
      },
    },
  };
};

export const countDetectors = (run: () => void) => {
  const calls = [0, 0, 0, 0];
  const restore: Array<() => void> = [];
  function track<T extends object, K extends keyof T>(obj: T, key: K, i: number) {
    const original = obj[key];
    if (typeof original !== 'function') throw new Error(String(key));
    Object.assign(obj, {
      [key]: (...args: never[]) => {
        calls[i] = calls[i]! + 1;
        return original(...args);
      },
    });
    restore.push(() => Object.assign(obj, { [key]: original }));
  }
  try {
    track(expr, 'findOverhangingExpressionDetails', 0);
    track(expr, 'findOccludedExpressionDetails', 1);
    track(expr, 'findPinprickEyeSlots', 2);
    track(eye, 'findNeonEyeSlots', 3);
    run();
    return calls;
  } finally {
    for (const reset of restore) reset();
  }
};

export const rayCounts = (model: CompiledModel, head: CubeNode, remote: number) => {
  const geometry = analyzeSceneGeometry(model.scene, model.textures);
  const source = geometry.obbs.find((o) => o.nodeId === head.id)!;
  let count = 0;
  const blockers = Array.from({ length: remote || 1 }, (_, i) => {
    const dx = remote ? 100 + i * 10 : 0;
    const center = [dx, 3, -10] as const;
    return {
      ...source,
      nodeId: String(i),
      opaque: true,
      eyeSurface: undefined,
      corners: source.corners.map(([x, y, z]) => [x + dx, y, z - 10] as const),
      get center() {
        count++;
        return center;
      },
    };
  });
  const scene = { ...geometry, obbs: [source, ...blockers] };
  eyeFailure(model, { scene, profile: 'creature', findings: createEyeFindings(model, scene) });
  return count;
};

export const overlappingRays = (model: CompiledModel, head: CubeNode, cube: CubeNode) => {
  // Equal projections keep ID order through median splits. Only the final cube has ink.
  const nodes = { ...model.scene.nodes };
  const chart = cube.faces.north;
  for (let i = 0; i < 17; i++) {
    const id = 'layer' + String(i).padStart(2, '0');
    const face = { ...chart, textureId: i === 16 ? 'mask' : 'clear' };
    nodes[id] = {
      ...cube,
      id,
      faces: { ...cube.faces, north: face, south: face, east: face, west: face },
    };
  }
  const scene = { ...model.scene, nodes };
  const geometry = analyzeSceneGeometry(scene, model.textures);
  const box = geometry.obbs.find((o) => o.nodeId === head.id)!;
  const binding = geometry.enabledFaces.find(
    (f) => f.nodeId === head.id && f.direction === 'north',
  )!;
  const layers = geometry.obbs.filter((o) => o.nodeId.startsWith('layer'));
  assert.equal(layers.length, 17);
  const raster = (bytes: Uint8Array) => ({ width: 4, height: 4, rgba: sealCanonicalRgba(bytes) });
  const clear = raster(new Uint8Array(64));
  const bytes = new Uint8Array(64).fill(255);
  for (const hole of [5, 6, 9, 10]) bytes[hole * 4 + 3] = 0;
  const mask = raster(bytes);
  const lookup = (id: string) => (id === 'mask' ? mask : clear);
  const exact = layers.map((o) => surfaceBlocker(o, o.eyeSurface!, [0, 0, -1], lookup));
  const indexed = visibleTexel(
    box,
    binding,
    { ...model, scene },
    indexEyeScene(
      { ...geometry, obbs: [box, ...layers] },
      indexEyeOwners(geometry, model.faceRig?.heads ?? []),
    ),
    lookup,
  )!;
  return (x: number, y: number) => {
    const hits = exact.filter((hit) => hit([x, y, -3]));
    assert.ok(hits.length <= 1);
    const visible = indexed.visible((3 - x) / 6, (6 - y) / 6) !== undefined;
    assert.equal(
      visible,
      hits.length === 0,
      JSON.stringify({ rotation: cube.transform.rotation, x, y }),
    );
    return visible;
  };
};

// Each overlap test reads query.x1 first, including checks at internal nodes.
export const queryComparisons = (size: number) => {
  const items = Array.from({ length: size }, (_, i) => ({
    x0: i * 2,
    x1: i * 2 + 1,
    y0: 0,
    y1: 1,
  }));
  const visit = indexEyeBounds(items);
  let comparisons = 0;
  for (let i = 0; i < size; i++) {
    const x = i * 2 + 0.5;
    const matches: number[] = [];
    visit(
      {
        x0: x,
        get x1() {
          comparisons++;
          return x;
        },
        y0: 0,
        y1: 1,
      },
      (item) => {
        matches.push(item.x0);
        return false;
      },
    );
    assert.deepEqual(matches, [i * 2]);
  }
  assert.ok(comparisons >= size);
  return comparisons;
};

export const buildWork = (model: CompiledModel, head: CubeNode, size: number) => {
  const geometry = analyzeSceneGeometry(model.scene, model.textures);
  const base = geometry.obbs.find((o) => o.nodeId === head.id)!;
  const north = geometry.enabledFaces.find((f) => f.nodeId === head.id && f.direction === 'north')!;
  let cornersRead = 0,
    boxesRead = 0;
  const obbs = Array.from({ length: size }, (_, i) => {
    const shift = ([x, y, z]: readonly [number, number, number]) => [x + 10 * i, y, z] as const;
    const corners = base.corners.map(shift),
      min = shift(base.aabbMin);
    return {
      ...base,
      nodeId: String(i),
      center: shift(base.center),
      aabbMax: shift(base.aabbMax),
      get corners() {
        cornersRead++;
        return corners;
      },
      get aabbMin() {
        boxesRead++;
        return min;
      },
    };
  });
  const scene = { ...geometry, obbs };
  const index = indexEyeScene(scene, indexEyeOwners(scene, [base.parentId!]));
  const headed = { ...model, faceRig: { ...model.faceRig!, heads: [base.parentId!] } };
  const views = obbs.map((box) => visibleTexel(box, north, headed, index, () => undefined)!);
  const work = { cornersRead, boxesRead };
  for (const view of views) assert.equal(view.visible(0.5, 0.5), 0.5);
  assert.deepEqual({ cornersRead, boxesRead }, work);
  return work;
};

export const boundsWork = (size: number) => {
  let copied = 0,
    reads = 0;
  const items: { x0: number; x1: number; y0: number; y1: number; id: number }[] = [];
  for (let i = 0; i < size; i++) {
    const x = (i * 71) % size,
      y = (i * 43) % size;
    items.push({
      id: i,
      get x0() {
        reads++;
        return x;
      },
      x1: x + size,
      y0: y,
      y1: y + size,
    });
  }
  const borrowed = new Proxy(Object.freeze(items), {
    get(target, key, receiver) {
      if (typeof key === 'string' && Number.isInteger(Number(key))) copied++;
      return Reflect.get(target, key, receiver);
    },
  });
  const visit = indexEyeBounds(borrowed);
  const buildReads = reads;
  assert.equal(copied, size);
  for (const x of [0, 1, size / 2, size, 2 * size]) {
    const query = { x0: x, x1: x, y0: x, y1: x };
    const hits: number[] = [];
    visit(query, (item) => {
      hits.push(item.id);
      return false;
    });
    assert.deepEqual(
      hits.sort((a, b) => a - b),
      Array.from(items)
        .filter((t) => t.x0 <= x && t.x1 >= x && t.y0 <= x && t.y1 >= x)
        .map((t) => t.id),
    );
  }
  let calls = 0;
  assert.ok(visit({ x0: size, x1: size, y0: size, y1: size }, () => ++calls === 1));
  assert.equal(calls, 1);
  return buildReads;
};

export const toneWork = (size: number) => {
  let reads = 0;
  const tones = Array.from({ length: size }, (_, i) => ({
    l: 0.4 + (i / size) * 0.2,
    c: i % 2 === 0 ? 0.08 : 0.3,
    get h() {
      reads++;
      return (i / size) * 360;
    },
  }));
  const matches = indexBodyTones(tones);
  for (let i = 0; i < size; i++) {
    const sample = { l: 0.5, c: 0.2, h: (i / size) * 360 };
    assert.equal(matches(sample), false);
    const first = reads;
    assert.equal(matches({ ...sample }), false);
    assert.equal(reads, first);
  }
  return reads;
};

export const verifyTones = (model: CompiledModel, head: CubeNode) => {
  const match = indexBodyTones(Array.from({ length: 16 }, (_, i) => ({ l: 0, c: 0, h: 359 - i })));
  for (const h of [1, 24, 359]) assert.ok(match({ l: 0.1, c: 0.04, h }));
  for (const [l, c, h] of [
    [0.10001, 0, 1],
    [0, 0.04001, 1],
    [0, 0, 24.001],
  ] as const)
    assert.ok(!match({ l, c, h }));
  const tex = model.textures[head.faces.north.textureId!]!;
  const geometry = analyzeSceneGeometry(model.scene, model.textures);
  const box = geometry.obbs.find((o) => o.nodeId === head.id)!;
  const nodes = { ...model.scene.nodes };
  const obbs = [0, 1, 2].map((i) => {
    const id = 'test' + i;
    const x = i === 2 ? 2 : 0;
    nodes[id] = {
      ...head,
      id,
      faces: { ...head.faces, north: { ...head.faces.north, uv: [x, 0, x + 2, 1] } },
    };
    return { ...box, nodeId: id, parentId: i === 1 ? 'child' : box.parentId };
  });
  let visits = 0;
  const details = ['#ffffff', '#ffffff', '#000000'].map((color, i) => ({
    id: String(i),
    get color() {
      visits++;
      return color;
    },
    x: i === 2 ? 2 : 0,
    y: 0,
    width: 2,
    height: 1,
    alpha: 255,
  }));
  const atlas = { ...tex, raster: { ...tex.raster!, canvasDetails: details } };
  const profiles = eye.createEyeProfiles(
    { ...model, scene: { ...model.scene, nodes }, textures: { [tex.id]: atlas } },
    { ...geometry, obbs, boneParents: new Map([['child', box.parentId]]) },
  );
  const child = profiles.profileFor(obbs[1]!);
  assert.ok(Math.abs(child.bodyL - hexToOklch('#ffffff').l) < 1e-9);
  assert.ok(!child.matchesTone(hexToOklch('#000000')));
  const profile = profiles.profileFor(box);
  assert.ok(profile.matchesTone(hexToOklch('#000000')));
  assert.equal(visits, 3);
  assert.ok(Math.abs(profile.bodyL - (hexToOklch('#ffffff').l * 2) / 3) < 1e-9);
  // Stamping both copies of the white face leaves only the visible black texel.
  const stamp = { ...model.faceRig!.eyes[0]!, bounds: [0, 0, 4, 1] as const, pixels: [0, 1] };
  const masked = {
    ...atlas,
    raster: {
      ...atlas.raster,
      canvasDetails: [...details, { ...details[2]!, id: 'hidden', width: 1, color: '#00ff00' }],
      alphaMasks: [{ id: 'erase', x: 2, y: 0, width: 1, height: 1, bits: '0' }],
    },
  };
  const stamped = eye.createEyeProfiles(
    {
      ...model,
      faceRig: { ...model.faceRig!, eyes: [stamp] },
      scene: { ...model.scene, nodes },
      textures: { [tex.id]: masked },
    },
    { ...geometry, obbs, boneParents: new Map([['child', box.parentId]]) },
  );
  assert.equal(stamped.profileFor(box).bodyL, 0);
  assert.ok(!stamped.profileFor(box).matchesTone(hexToOklch('#00ff00')));
  assert.ok(!stamped.profileFor(box).matchesTone(hexToOklch('#ffffff')));
  assert.ok(profile.matchesTone(hexToOklch('#ffffff')));
};
