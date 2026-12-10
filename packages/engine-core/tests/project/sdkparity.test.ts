import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { emptyHooksDocument, generateRuntimeSdk, type HooksDocument } from '../../src';
import { patchThreeTerrainArrayShaderSource } from '../../src/exports/worldSdk';
import type { GltfDocument, GltfNode } from '../../src/export/targets/gltf/contract';
import { appendHooksToGltfDocument } from '../../src/export/targets/gltf/hooksEmit';
import { multiplyMat4, trsMat4, type Mat4 } from '../../src/export/targets/gltf/mesh/transform';

/**
 * Cross-engine SDK parity: the GLB hook nodes are the one authority for anchor and
 * hitzone placement, clip extras are the one authority for cues and loop mode, and the
 * Unity SDK crosses glTF space with one conversion rule.
 */

// 1. Conformance fixture: a rest-rotated bone chain (arm rotated 90 deg about Z).
const SIN45 = Math.SQRT1_2;
const nodes: GltfNode[] = [
  { name: 'root', children: [1], extras: { ashfoxId: 'root', ashfoxKind: 'bone' } },
  {
    name: 'arm',
    translation: [0.5, 1, 0],
    rotation: [0, 0, SIN45, SIN45],
    extras: { ashfoxId: 'arm', ashfoxKind: 'bone' },
  },
];
const document = {
  asset: { version: '2.0' },
  scene: 0,
  scenes: [{ nodes: [0] }],
  nodes,
} as unknown as GltfDocument;
const hooks: HooksDocument = {
  ...emptyHooksDocument('rig'),
  anchors: [
    {
      id: 'hand_tip',
      schema: 'std.slot',
      position: [8, 24, 2],
      normal: [0, 1, 0],
      rotation: [0, 0, 0],
      space: '3d',
      bone: 'arm',
      props: {},
    },
  ],
  colliders: {
    profile: 'creature',
    colliders: [],
    hitzones: [
      {
        id: 'forearm',
        bone: 'arm',
        shape: 'box',
        multiplier: 1.5,
        tag: 'limb',
        center: [0.25, 1.25, 0.1],
        localCenter: [-0.25, 0.25, 0.1],
        size: [0.5, 0.2, 0.2],
      },
    ],
  },
} as unknown as HooksDocument;

const out = appendHooksToGltfDocument(document, hooks, { unitScale: 1 / 16 });
const worldOf = (index: number): Mat4 => {
  const chain: number[] = [];
  for (let cur: number | undefined = index; cur !== undefined;) {
    chain.unshift(cur);
    cur = out.nodes.findIndex((n) => n.children?.includes(cur!));
    if (cur < 0) cur = undefined;
  }
  return chain.reduce<Mat4>(
    (acc, idx) => {
      const n = out.nodes[idx]!;
      return multiplyMat4(
        acc,
        trsMat4(n.translation ?? [0, 0, 0], n.rotation ?? [0, 0, 0, 1], n.scale ?? [1, 1, 1]),
      );
    },
    trsMat4([0, 0, 0], [0, 0, 0, 1], [1, 1, 1]),
  );
};
const near = (actual: number, expected: number, label: string): void =>
  assert.ok(Math.abs(actual - expected) < 1e-6, `${label}: ${actual} != ${expected}`);
const nodeIndex = (name: string): number => {
  const idx = out.nodes.findIndex((n) => n.name === name);
  assert.ok(idx >= 0, `missing ${name}`);
  return idx;
};

for (const [name, expected] of [
  ['anchor_hand_tip', [0.5, 1.5, 0.125]],
  ['hitzone_forearm', [0.25, 1.25, 0.1]],
] as const) {
  const idx = nodeIndex(name);
  assert.ok(out.nodes[1]!.children?.includes(idx), `${name} is parented under its bone`);
  const world = worldOf(idx);
  expected.forEach((v, axis) => near(world[12 + axis]!, v, `${name} world[${axis}]`));
}
// The hitzone frame stays model-axis aligned at rest so `size` keeps model axes.
const hzWorld = worldOf(nodeIndex('hitzone_forearm'));
near(hzWorld[0]!, 1, 'hitzone x axis');
near(hzWorld[5]!, 1, 'hitzone y axis');
near(hzWorld[10]!, 1, 'hitzone z axis');

// 2. SDKs resolve anchors and hitzones only from the GLB nodes, never from hooks.json positions.
const SAMPLE = { name: 'parity', assets: [{ id: 'm', kind: 'model' as const, model: 'm.glb' }] };
const sdkFile = (target: 'three' | 'unity' | 'godot', name: string): string => {
  const file = generateRuntimeSdk(target, SAMPLE).find((f) => f.fileName === name);
  assert.ok(file, `missing ${target} ${name}`);
  return file.content;
};
const three = sdkFile('three', 'ashfox-three.ts');
const csRuntime = sdkFile('unity', 'AshfoxRuntime.cs');
const csActor = sdkFile('unity', 'AshfoxAssetActor.cs');
const gdRuntime = sdkFile('godot', 'ashfox_runtime.gd');
const gdActor = sdkFile('godot', 'ashfox_actor.gd');
for (const src of [three, csActor, gdActor]) {
  assert.doesNotMatch(src, /position\[0\]\s*\/\s*16|float\(pos\[0\]\) \/ 16/);
  assert.match(src, /has no GLB node/);
}
assert.doesNotMatch(csActor, /localCenter/);
assert.match(csActor, /_bones\.TryGetValue\("hitzone_" \+ hz\.id, out var node\)/);
assert.match(gdActor, /find_child\("hitzone_" \+ hz_id, true, false\)/);
assert.doesNotMatch(gdActor, /hz\.get\("center"/);

// 3. Clip extras authority: both native SDKs read the exporter's extras keys from the GLB.
for (const src of [csRuntime, gdRuntime]) {
  for (const key of ['ashfoxLoop', 'ashfoxDurationSeconds', 'ashfoxCues', '0x46546C67']) {
    assert.ok(src.includes(key), key);
  }
}
// Every exported loop mode is accepted; `hold_on_last_frame` is a valid non-looping clip.
assert.ok(csRuntime.includes('ex.ashfoxLoop != "hold_on_last_frame"'), 'unity accepts hold');
assert.ok(gdRuntime.includes('["loop", "once", "hold_on_last_frame"]'), 'godot accepts hold');
assert.match(csRuntime, /public void RegisterModelGlb\(string assetId, byte\[\] glb\)/);
assert.match(gdRuntime, /func register_model_glb\(asset_id: String, glb_path: String\) -> void:/);
assert.match(csActor, /_runtime\.FindClipMeta\(AssetId, clipName\)/);
assert.match(gdActor, /_runtime\.find_clip_meta\(asset_id, clip_name\)/);
assert.match(
  gdActor,
  /Animation\.LOOP_LINEAR if \(allow_loop and bool\(_clip_meta\.get\("loop", false\)\)\)/,
);
assert.doesNotMatch(csActor, /clip\.events|OnAshfoxVfxCue/);
assert.doesNotMatch(gdActor, /TYPE_METHOD/);
for (const kind of ['"vfx"', '"sound"']) {
  assert.ok(csActor.includes(`cue.kind == ${kind}`), kind);
  assert.ok(gdActor.includes(`kind == ${kind}`), kind);
}

// 4. VFX lifecycle: spec-required registration, clip restart on spawn, timed retire.
assert.match(csRuntime, /RegisterVfxPrefab\(string id, GameObject prefab, AshfoxVfxSpec spec\)/);
assert.match(csRuntime, /RestartVfxClip\(instance, loop\)/);
assert.match(csRuntime, /if \(!vfx\.loop\) \{ ReturnVfx\(vfx\.id, vfx\.go\); continue; \}/);
assert.match(csRuntime, /TickVfx\(dt\);/);
assert.match(
  gdRuntime,
  /func register_vfx_scene\(vfx_id: String, scene_res: PackedScene, spec: Dictionary\)/,
);
assert.match(gdRuntime, /_restart_vfx_clip\(instance, loop\)/);
assert.match(gdRuntime, /recycle_vfx\(str\(entry\["id"\]\), entry\["node"\]\)/);
assert.match(gdRuntime, /\t_tick_vfx\(dt\)/);

// 5. Unity handedness: one glTF-to-Unity rule for colliders and every world query.
assert.match(
  csRuntime,
  /ToUnity\(float\[\] v\) => v != null && v\.Length >= 3 \? new Vector3\(-v\[0\], v\[1\], v\[2\]\)/,
);
assert.match(csActor, /var center = AshfoxGltfSpace\.ToUnity\(item\.center\);/);
for (const query of ['IsWalkableAt(', 'ZonesAt(', 'ChunksInRadius(', 'FindPath(']) {
  const start = csRuntime.indexOf(query);
  assert.ok(start >= 0, query);
  const body = csRuntime.slice(start, start + 900);
  assert.match(body, /AshfoxGltfSpace\./, query);
}
assert.match(csRuntime, /z\.spawnPoints\.Add\(AshfoxGltfSpace\.ToUnity\(/);

// 6. Unity non-power-of-two heightfield resampling covers 0..res-1 smoothly without plateau clamping.
assert.match(csRuntime, /SampleHeight01\(byte\[\] heightBin, int n, float fx, float fz\)/);
assert.match(csRuntime, /Mathf\.Clamp\(\(gz \/ \(float\)\(res - 1\)\) \* n - 0\.5f, 0f, n - 1\)/);
const [nSrc, resDst] = [48, 65];
const srcBin = new Uint8Array(nSrc * nSrc * 2);
for (let z = 0; z < nSrc; z += 1) {
  for (let x = 0; x < nSrc; x += 1) {
    const val = Math.round(((z + x) / (2 * (nSrc - 1))) * 65535);
    const off = (z * nSrc + x) * 2;
    srcBin[off] = val & 0xff;
    srcBin[off + 1] = (val >>> 8) & 0xff;
  }
}
const readSrc = (x: number, z: number): number => {
  const o = (z * nSrc + x) * 2;
  return (srcBin[o]! | (srcBin[o + 1]! << 8)) / 65535;
};
const sampleUnity01 = (fx: number, fz: number): number => {
  const x0 = Math.max(0, Math.min(nSrc - 1, Math.floor(fx)));
  const z0 = Math.max(0, Math.min(nSrc - 1, Math.floor(fz)));
  const x1 = Math.min(nSrc - 1, x0 + 1);
  const z1 = Math.min(nSrc - 1, z0 + 1);
  const tx = Math.max(0, Math.min(1, fx - x0));
  const tz = Math.max(0, Math.min(1, fz - z0));
  const a = readSrc(x0, z0) + (readSrc(x1, z0) - readSrc(x0, z0)) * tx;
  const b = readSrc(x0, z1) + (readSrc(x1, z1) - readSrc(x0, z1)) * tx;
  return a + (b - a) * tz;
};
const diagHeights = Array.from({ length: resDst }, (_, gz) => {
  const gx = resDst - 1 - gz;
  const fz = Math.max(0, Math.min(nSrc - 1, (gz / (resDst - 1)) * nSrc - 0.5));
  const fx = Math.max(0, Math.min(nSrc - 1, (1 - gx / (resDst - 1)) * nSrc - 0.5));
  return sampleUnity01(fx, fz);
});
assert.equal(diagHeights[0], 0);
assert.ok(Math.abs(diagHeights[resDst - 1]! - 1) < 1e-4);
assert.ok(diagHeights[60]! > diagHeights[50]! && diagHeights[50]! > diagHeights[40]!);

// 7. Cross-engine parity: bitmask orient, mipLevel POM, zero per-frame tree scans, interior_props cull.
const rootDir = path.resolve(__dirname, '../../../..');
const readRepo = (rel: string) => fs.readFileSync(path.join(rootDir, rel), 'utf8');
const csTerrainArr = readRepo('library/sdk/unity/v6/shaders/AshfoxWorldTerrainArray.shader');
const gdTerrainArr = readRepo('library/sdk/godot/v4/shaders/ashfox_terrain_arr.gdshader');
const threePom = patchThreeTerrainArrayShaderSource(
  THREE.ShaderLib.standard.vertexShader,
  THREE.ShaderLib.standard.fragmentShader,
).fragmentShader;
assert.equal(
  /float\s+_OrientMask\s*\[\s*64\s*\]|orient_mask\s*\[\s*64\s*\]|uOrientMask\s*\[\s*64\s*\]|ashfoxCellDihedral|ashfox_cell_dihedral|uAshfoxLayerOrientMask|_OrientMaskLo/.test(
    csTerrainArr + gdTerrainArr + threePom,
  ),
  false,
);
assert.match(threePom, /vAshfoxTView[\s\S]*textureLod\(uAshfoxTerrainOrmhArr/);
assert.match(csTerrainArr, /vAshfoxMacroVal[\s\S]*SampleLevel\(sampler_OrmhArr/);
assert.match(gdTerrainArr, /vAshfoxMacroVal[\s\S]*textureLod\(ormh_arr/);
assert.match(gdRuntime, /textureLod\(ormh_arr/);
assert.equal(readRepo('library/sdk/three/core/worldPost.ts').includes('scene.traverse'), false);
for (const s of [
  csRuntime.slice(
    csRuntime.indexOf('public void UpdateWater('),
    csRuntime.indexOf('private static bool IsFloraRenderer('),
  ),
  csRuntime.slice(
    csRuntime.indexOf('public void UpdateFlora('),
    csRuntime.indexOf('public bool UnloadChunk('),
  ),
  csRuntime.slice(
    csRuntime.indexOf('private bool HasVisibleWaterInFrustum('),
    csRuntime.indexOf('public static Texture2DArray'),
  ),
  gdRuntime.slice(
    gdRuntime.indexOf('func update_water('),
    gdRuntime.indexOf('static func _is_flora_mesh('),
  ),
  gdRuntime.slice(
    gdRuntime.indexOf('func _push_flora_param('),
    gdRuntime.indexOf('func _bind_water_layers_cached('),
  ),
  gdRuntime.slice(
    gdRuntime.indexOf('func _has_visible_water_in_frustum('),
    gdRuntime.indexOf('static func build_terrain_texture_array('),
  ),
]) {
  assert.ok(s.length > 0 && !/GetComponentsInChildren|while not stack\.is_empty/.test(s));
}
assert.match(
  csRuntime,
  /InteriorCullDistanceM = 64f;[\s\S]*IsUnderRole\([^)]*"interior_props"\)[\s\S]*ShadowCastingMode\.Off[\s\S]*AshfoxInteriorPropLayer/,
);
assert.match(
  gdRuntime,
  /INTERIOR_CULL_DIST_M: float = 64\.0[\s\S]*is_under_role\([^)]*"interior_props"\)[\s\S]*SHADOW_CASTING_SETTING_OFF[\s\S]*visibility_range_end = AshfoxWorldBatch\.INTERIOR_CULL_DIST_M/,
);
assert.match(gdRuntime, /set_surface_override_material\(s,/);
assert.equal(
  gdRuntime
    .slice(
      gdRuntime.indexOf('func _index_and_share_scope('),
      gdRuntime.indexOf('if _is_water_mesh(cur):'),
    )
    .includes('material_override'),
  false,
  'Godot multi-surface scatter deduplicates per surface without overwriting mi.material_override',
);
assert.match(csRuntime, /StampWaterMeshToGrid[\s\S]*mesh\.vertices/);
assert.equal(csRuntime.includes('StampWaterBoundsToGrid'), false);
assert.match(gdRuntime, /_stamp_water_mesh[\s\S]*Mesh\.ARRAY_VERTEX/);
assert.equal(gdRuntime.includes('_stamp_water_aabb'), false);
