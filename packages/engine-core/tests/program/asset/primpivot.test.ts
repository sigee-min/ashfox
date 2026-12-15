import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  exportProductionProjectResolved,
  openAssetProject,
  rasterizeTexture,
  encodeCanonicalPng,
} from '../../../src';
import { compileDirectoryWorkspace } from '../../support/camera';
import { readMeshWorldPositions, windingDecoderReady } from '../../support/winding';

const wsConfig = JSON.stringify({
  format: 'ashfox-workspace',
  version: 1,
  name: 'prim_pivot_demo',
  packages: [
    {
      name: 'demo',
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

const source = `ashfox 1
model main {
  resource R : rig_contract {
    handedness = right;
    frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }
    socket mount: Grip { joint = hand; capacity = one; }
    joint root {
      parent = none; role = root;
      frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }
      channels = rotation; mirror = none;
    }
    joint hand {
      parent = root; role=prop;attachment=held;
      frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }
      channels = rotation; mirror = none;
    }
  }
  resource Grip : socket_contract {}
  skeleton S : R {
    bind root { parent_origin = (0u, 10u, 0u); frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); } }
    bind hand { parent_origin = (4u, 2u, -1u); frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); } }
  }
  resource Skin : surface_contract {
    chart base { layout = box; coverage = opaque; }
    chart part { layout = box; coverage = opaque; }
    chart cyl { layout = box; coverage = opaque; }
    material = opaque;
  }
  surface coat: Skin {
    material = opaque;
    texture tex {
      background = bg; background_alpha = 255;
      palette { bg = #202020; metal = (#505860, #78828c, #a0aab4); }
      chart base { layout = box; fill = metal; roughness = 0.35; metallic = 0.85; }
      chart part { layout = box; fill = metal; roughness = 0.35; metallic = 0.85; }
      chart cyl { layout = box; fill = metal; roughness = 0.35; metallic = 0.85; }
    }
  }
  component Host {
    requires rig skeleton: R;
    requires surface skin: Skin;
    provides socket mount: Grip capacity = one;
    bind bone root to skeleton.root;
    bind bone hand to skeleton.hand;
    bind socket mount to bone hand {
      frame { at = (2u, -3u, 4u); x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }
    }
    geometry {
      bone root {
        cube base { at = (-2u, 10u, -2u); size = (4u, 4u, 4u); surface = skin.base; }
        bone hand {}
      }
    }
  }
  component Prop {
    requires socket grip: Grip;
    requires surface skin: Skin;
    bind socket grip to bone root { frame { at = (0u, 0u, 0u); x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); } }
    geometry {
      bone root {
        cube c_rot { at = (-1u, 4u, -1u); size = (2u, 2u, 2u); pivot = (0.5u, 0u, -1u); rotate = (-14deg, 0deg, 0deg); surface = skin.part; }
        taper t_rot { at = (-1u, 6u, -1u); size = (2u, 2u, 2u); top_scale = (0.4, 0.4); axis = y; pivot = (0.5u, 0u, -1u); rotate = (-14deg, 0deg, 0deg); surface = skin.part; }
        wedge w_rot { at = (-1u, 8u, -1u); size = (2u, 2u, 2u); slope = north; pivot = (0.5u, 0u, -1u); rotate = (-14deg, 0deg, 0deg); surface = skin.part; }
        cylinder cyl_rot { at = (0u, 0u, 0u); radius = 1u; radius_top = 1u; height = 4u; sides = 8; axis = y; pivot = (0.5u, 0u, -1u); rotate = (-14deg, 0deg, 0deg); surface = skin.cyl; }
        taper t_nopiv { at = (-1u, 10u, -1u); size = (2u, 2u, 2u); top_scale = (0.5, 0.5); axis = y; rotate = (10deg, 0deg, 0deg); surface = skin.part; }
      }
    }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = S;
  use host : Host { skeleton = R; skin = coat; }
  use prop : Prop { skin = coat; }
  connect host.mount -> prop.grip;
}`;

interface GlbJson {
  nodes: Array<{
    name?: string;
    translation?: [number, number, number];
    mesh?: number;
  }>;
  meshes: Array<{ primitives: Array<{ attributes: Record<string, number> }> }>;
  accessors: Array<{ min?: number[]; max?: number[] }>;
}

const parseGlbJson = (glb: Uint8Array): GlbJson => {
  const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  const len = view.getUint32(12, true);
  return JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + len))) as GlbJson;
};

const validator = require('gltf-validator') as {
  validateBytes: (data: Uint8Array) => Promise<{
    issues: { numErrors: number; messages: unknown[] };
  }>;
};

// `axis`, `slope` and `sides` are optional with compiler defaults; the model reference table
// must say so instead of listing them as required.
const checkDocumentedDefaults = (): void => {
  const bare = source
    .replace('top_scale = (0.4, 0.4); axis = y;', 'top_scale = (0.4, 0.4);')
    .replace('slope = north; ', '')
    .replace('sides = 8; axis = y; ', '');
  const compiled = compileDirectoryWorkspace(wsConfig, [
    { path: 'assets/models/main.ashfox', source: bare },
  ]);
  assert.equal(compiled.ok, true, compiled.ok ? '' : JSON.stringify(compiled.diagnostics));
  const prod = compiled.ok ? compiled.products[0]! : null;
  const nodes = prod?.kind === 'model' ? prod.model.scene.nodes : {};
  const taper = nodes['prop/root/t_rot'];
  const wedge = nodes['prop/root/w_rot'];
  const cyl = nodes['prop/root/cyl_rot'];
  assert.ok(taper?.kind === 'taper' && taper.axis === 'y');
  assert.ok(wedge?.kind === 'wedge' && wedge.slope === 'north');
  assert.ok(cyl?.kind === 'cylinder' && cyl.axis === 'y' && cyl.sides === 8);
  const doc = fs.readFileSync(
    path.resolve(__dirname, '../../../../../docs/language/model.md'),
    'utf8',
  );
  for (const [kind, option, fallback] of [
    ['taper', 'axis', 'y'],
    ['wedge', 'slope', 'north'],
    ['cylinder', 'axis', 'y'],
    ['cylinder', 'sides', '8'],
  ] as const) {
    const row = doc
      .split('\n')
      .find((line) => line.startsWith('|') && line.split('|', 2)[1]?.trim() === `\`${kind}\``);
    assert.ok(row, `Missing geometry reference row for ${kind}`);
    const [, , required = '', optional = ''] = row.split(/(?<!\\)\|/);
    assert.ok(!required.includes(`\`${option}\``), `${kind}.${option} is not required`);
    assert.match(optional, new RegExp(`\`${option}\` \\([^)]*default \`${fallback}\``));
  }
};

const run = async (): Promise<void> => {
  const compiled = compileDirectoryWorkspace(wsConfig, [
    { path: 'assets/models/main.ashfox', source },
  ]);
  assert.equal(compiled.ok, true, compiled.ok ? '' : JSON.stringify(compiled.diagnostics));
  if (!compiled.ok) return;
  const prod = compiled.products[0]!;
  assert.equal(prod.kind, 'model');
  if (prod.kind !== 'model') return;

  // Component offset = root(0,10,0) + hand(4,2,-1) + mount(2,-3,4) = (6, 9, 3).
  const offset = [6, 9, 3] as const;
  const expectedPivot = [0.5 + offset[0], 0 + offset[1], -1 + offset[2]] as const;
  const nodes = prod.model.scene.nodes;

  for (const id of ['prop/root/c_rot', 'prop/root/t_rot', 'prop/root/w_rot', 'prop/root/cyl_rot']) {
    const node = nodes[id];
    assert.ok(node, `missing node ${id}`);
    assert.deepEqual(
      node.transform.pivot,
      expectedPivot,
      `${id} pivot must shift by componentOffset identically to cube`,
    );
  }

  const cubeNode = nodes['prop/root/c_rot']!;
  const taperNode = nodes['prop/root/t_rot']!;
  const wedgeNode = nodes['prop/root/w_rot']!;
  const cylNode = nodes['prop/root/cyl_rot']!;
  const noPivTaper = nodes['prop/root/t_nopiv']!;
  assert.equal(cubeNode.kind, 'cube');
  assert.equal(taperNode.kind, 'taper');
  assert.equal(wedgeNode.kind, 'wedge');
  assert.equal(cylNode.kind, 'cylinder');
  assert.equal(noPivTaper.kind, 'taper');
  if (
    cubeNode.kind === 'cube' &&
    cubeNode.geometryMode === 'axis-box' &&
    taperNode.kind === 'taper' &&
    wedgeNode.kind === 'wedge' &&
    cylNode.kind === 'cylinder' &&
    noPivTaper.kind === 'taper'
  ) {
    assert.deepEqual(cubeNode.bounds.from, [offset[0] - 1, offset[1] + 4, offset[2] - 1]);
    assert.deepEqual(taperNode.bounds.from, [offset[0] - 1, offset[1] + 6, offset[2] - 1]);
    assert.deepEqual(wedgeNode.bounds.from, [offset[0] - 1, offset[1] + 8, offset[2] - 1]);
    assert.deepEqual(cylNode.origin, [offset[0], offset[1], offset[2]]);
    assert.deepEqual(noPivTaper.transform.pivot, offset);
  }

  const opened = openAssetProject({
    workspace: prod.workspace,
    entry: prod.entry,
    identity: { id: 'main', revision: 'r1', createdAt: '2026-01-01T00:00:00.000Z' },
  });
  assert.equal(opened.ok, true);
  if (!opened.ok) return;
  const doc = opened.project.document;
  const textures = new Map(Object.values(doc.textures).map((t) => [t.source.key, t]));
  const bundle = await exportProductionProjectResolved(
    opened.project,
    { target: 'glb', modelPath: 'main' },
    {
      resolveBlob: async (ref) => {
        const t = textures.get(ref.key);
        return t
          ? { bytes: encodeCanonicalPng(rasterizeTexture(doc, t)), contentType: 'image/png' }
          : null;
      },
    },
  );
  const glbFile = bundle.files.find((f) => f.path.endsWith('.glb'));
  assert.ok(glbFile && glbFile.kind === 'binary');
  const rep = await validator.validateBytes(glbFile.data);
  assert.equal(rep.issues.numErrors, 0, JSON.stringify(rep.issues.messages));

  await windingDecoderReady;
  // Verify the exported GLB compiles cleanly with co-located geometry (no detached pivot offset).
  const gltf = parseGlbJson(glbFile.data);
  assert.ok(gltf.meshes.length >= 1);
  const worldPos = readMeshWorldPositions(glbFile.data);
  assert.ok(worldPos.length >= 9);
  let [minX, maxX, minY] = [Infinity, -Infinity, Infinity];
  for (let i = 0; i < worldPos.length; i += 3) {
    minX = Math.min(minX, worldPos[i]!);
    maxX = Math.max(maxX, worldPos[i]!);
    minY = Math.min(minY, worldPos[i + 1]!);
  }
  // Base cube is at y=10..14 (0.625..0.875m); prop primitives at offset=(6,9,3) must stay >= y=0.5m, never near y=0.
  assert.ok(minY >= 0.5, `expected all GLB vertices co-located above y=0.5m, got minY=${minY}`);
  assert.ok(maxX <= 0.55 && minX >= -0.2, `expected co-located X bounds, got [${minX}, ${maxX}]`);
  checkDocumentedDefaults();
  console.log('custom primitive pivot shift regression tests ok');
};

const pending = run();
(
  globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] }
).__ashfoxEngineTestPromises?.push(pending);
