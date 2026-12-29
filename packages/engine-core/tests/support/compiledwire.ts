import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compileNodeBundle, readGameAssetManifest, readSnapshot } from '../../../asset-build/src';
import { buildStandaloneWorkspace } from '../../src/project/directory/slice';
import { compileDirectoryWorkspace } from './camera';
import { loadStdLibsCached } from './stdlibs';
import type { ManifestCase } from './gamecases';
import { parseGlbJson } from './glb';
import type { GltfDocument } from '../../src/export/targets/gltf/contract';

const REPO = path.resolve(__dirname, '../../../..');
const weapons = [
  ['signal_charge', 1, false],
  ['kestrel', 1, true],
  ['osprey', 2, true],
] as const;
const copySources = (root: string) => {
  const source = (kind: string, name: string, format: string, id: string) => {
    const rel = `assets/${kind}/${name}.ashfox`;
    const dest = path.join(root, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(REPO, 'docs/showcase', rel), dest);
    return { kind, name, format, id };
  };
  const holds = ['bed', 'hull', 'box'].map((name) => {
    const moving = name === 'bed',
      lid = name === 'box';
    const dest = path.join(root, 'assets/models', name + '.ashfox');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const model = `ashfox 1 model ${name} {
      import "std/model/rig/door" as rig;
      import "std/asset/furniture/finishes" as shop;
      component Hold {
        requires rig frame : rig.DoorRig; requires surface skin : shop.${lid ? 'WritingDeskFinish' : 'SpruceChestFinish'};
        ${moving ? '' : 'bind bone root to frame.root;'} bind bone left to frame.left; bind bone right to frame.right;
        geometry { bone ${moving ? 'left' : 'root'} {
          cube floor { at = (-4u,1u,-3u); size = (8u,1u,6u); surface = skin.oak1; }
          cube wall { at = (-4u,2u,-3u); size = (1u,3u,6u); surface = skin.brass1; mirror_x = other; }
          ${name === 'hull' ? 'cube rail { at = (-5u,4u,-3u); size = (1u,1u,6u); surface = skin.spruce1; mirror_x = starboard; }' : 'cube runner { at = (-3u,0u,-3u); size = (1u,1u,6u); surface = skin.spruce1; mirror_x = right_runner; }'}
          ${lid ? 'cube front { at = (-3u,2u,-3u); size = (6u,3u,1u); surface = skin.spruce2; } cube back { at = (-3u,2u,2u); size = (6u,3u,1u); surface = skin.spruce2; }' : ''}
          locator load { role = "${moving ? 'seat' : 'cargo'}"; at = (${moving ? '8u,2u,1u' : '0u,2u,0u'}); rotate = (0deg,90deg,0deg);
            capacity = (${lid ? '4u' : '6u'},3u,6u); load = (4u,3u,4u);
            ${moving ? 'entry = (6u,0u,0u); exit = (-6u,0u,0u);' : 'entry = (0u,6u,0u); exit = (0u,6u,0u);'}
            clip = "open"; time = 1s; }
        } bone right { cube skid { at = (1u,0u,-3u); size = (1u,1u,6u); surface = skin.spruce1; } }
        ${name === 'hull' ? 'bone left { cube keel { at = (-2u,0u,-3u); size = (1u,1u,6u); surface = skin.spruce1; } }' : ''}
        ${lid ? 'bone left { cube cover { at = (-5u,5u,-4u); size = (10u,1u,8u); surface = skin.birch1; } }' : ''} }
      }
      settings { density = 16; forward = north; profile = prop; }
      skeleton = rig.RailFrame; motions = [open = rig.${moving ? 'swing_open' : 'slide_open'}];
      use body : Hold { frame = rig.DoorRig; skin = shop.${lid ? 'WritingDeskFinish' : 'SpruceChestFinish'}; }
    }`;
    fs.writeFileSync(dest, model);
    const file = 'assets/' + name + '.ashfox';
    const { configJson } = buildStandaloneWorkspace({
      libraries: [{ name: 'std' }],
      entries: [{ name, path: file }],
      filePaths: [file],
    });
    for (const [target, before, after, error] of [
      ['box', 'time = 1s', 'time = 0s', /Obstructed/],
      ['hull', 'load = (4u', 'load = (7u', /fit capacity/],
      ['bed', '8u,2u,1u', '8u,3u,1u', /Unsupported/],
      ['bed', 'role =', 'frame = "pull_left"; role =', /one anchor/],
      ['bed', '(6u,3u,6u)', '(6u,3u,8u)', /Occupied interior/],
    ] as const) {
      if (target !== name) continue;
      const bad = compileDirectoryWorkspace(
        configJson,
        [{ path: file, source: model.replace(before, after) }],
        loadStdLibsCached(),
      );
      assert.ok(!bad.ok);
      assert.match(bad.diagnostics[0]!.message, error);
    }
    if (name === 'hull') {
      for (const [a, b] of ['ab', 'ba']) {
        for (const [at, size, angle, other, depth, supported] of [
          ['-5u,0u,0u', '9u,1u,8u', 45, '-3u,0u,-3u', 2, false],
          ['-4u,0u,0u', '9u,1u,8u', -45, '1u,0u,-3u', 2, false],
          ['-2u,0u,-2u', '2u,1u,4u', 0, '0u,0u,-2u', 4, true],
          ['-2u,0u,-2u', '2u,1u,4u', 0, '1u,0u,-2u', 4, false],
        ] as const) {
          const source = model.replace(
            /cube floor .*?settings/su,
            `
            cube ${a} { at = (${at}); size = (${size});
              pivot = (0u,0u,0u); rotate = (0deg,${angle}deg,0deg); surface = skin.oak1; }
            cube ${b} { at = (${other}); size = (2u,1u,${depth}u); surface = skin.spruce1; }
            cube brace { at = (0u,-1u,0u); size = (1u,1u,1u); surface = skin.brass1; }
            locator load { role = "cargo"; at = (0u,1u,0u); capacity = (4u,4u,4u); load = (4u,4u,4u);
              entry = (0u,8u,0u); exit = (0u,8u,0u); }
          } bone left {} bone right {} } } settings`,
          );
          const result = compileDirectoryWorkspace(
            configJson,
            [{ path: file, source }],
            loadStdLibsCached(),
          );
          assert.equal(result.ok, supported, `${a} at ${angle}deg, ${b} at ${other}`);
          if (!result.ok)
            assert.match(result.diagnostics[0]!.message, /body\/root\/load: Unsupported floor/);
        }
      }
    }
    return { kind: 'models', name, format: 'glb', id: name };
  });
  fs.mkdirSync(path.join(root, 'assets/sprites'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'assets/sprites/stitched_panel.ashfox'),
    `ashfox 1 sprite stitched_panel {
    profile = ui_9slice; canvas = (16px,16px); slice = (2px,2px,2px,2px);
    export resource ink : material { ramp = [#151828,#405479,#7f9bb8,#ddfaff]; }
    rect body { at = (3px,4px); size = (8px,6px); material = ink; tone = 2; }
    frame rest {}
    frame lift { override { target = "body"; move = (0px,-1px); } }
    clip entry { ticks_per_second = 12; loop = once; steps = [(lift,2),(rest,1)]; events = [(0,start)]; }
    clip pulse { ticks_per_second = 12; loop = loop; bind { state = hover; enter = entry; }
      steps = [(rest,2),(lift,3),(rest,1)]; events = [(0,a),(2,b),(2,c),(5,d)]; }
    clip home { ticks_per_second = 12; loop = once; steps = [(rest,2),(lift,1)]; bind { state = idle; } }
    clip pick { ticks_per_second = 12; loop = once; steps = [(rest,2),(lift,1)]; bind { state = selected; } }
    clip lock { ticks_per_second = 12; loop = once; steps = [(rest,2),(lift,1)]; bind { state = disabled; } }
  }`,
  );
  return [
    ...holds,
    ...weapons.map(([name, hands]) => {
      const model = loadStdLibsCached().get('std/asset/folk/shooter/' + name)!;
      fs.writeFileSync(
        path.join(root, 'assets/models', name + '.ashfox'),
        model.replace('hands = 2', 'hands = ' + hands),
      );
      return { kind: 'models', name, format: 'glb', id: name };
    }),
    source('models', 'tideline_heron', 'glb', 'bird.heron'),
    { kind: 'sprites', name: 'stitched_panel', format: 'png', id: 'ui.panel' },
    source('structures', 'kiln_hall', 'glb', 'structure.kiln'),
    source('vfx', 'aurora_pulse', 'glb', 'fx.pulse'),
    source('sounds', 'leaf_steps', 'wav', 'sfx.steps'),
    source('sounds', 'wind_tunnel', 'wav', 'sfx.wind'),
  ];
};

const configuration = (sources: ReturnType<typeof copySources>) => ({
  libraries: [{ name: 'std' }],
  format: 'ashfox-workspace',
  version: 1,
  name: 'game-wire-conformance',
  packages: [
    {
      name: 'quay',
      root: 'assets/module/quay',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        entries: [],
        modules: ['quay', 'hits', 'layers'].map((id) => ({
          subpath: './' + id,
          path: id + '.ashfox',
        })),
        dependencies: [],
      },
    },
    ...[...new Set(sources.map((s) => s.kind))].map((kind) => ({
      name: kind,
      root: `assets/${kind}`,
      manifest: {
        format: 'ashfox-package',
        version: 1,
        entries: sources
          .filter((s) => s.kind === kind)
          .map((s) => ({
            name: s.name,
            path: `${s.name}.ashfox`,
          })),
        modules: [],
        dependencies: [],
      },
    })),
  ],
  include: ['assets/**/*.ashfox'],
  ignore: [],
  build: { directory: 'dist/build' },
  exports: sources.map((s) => ({
    name: s.name,
    entry: { packageName: s.kind, entryName: s.name },
    format: s.format,
    directory: `dist/${s.name}`,
  })),
  packs: ['wav', 'ogg'].map((audio) => ({
    name: `wire_${audio}`,
    ...(audio === 'wav' ? { impacts: 'quay/hits' } : {}),
    format: 'game_assets',
    directory: `dist/${audio}`,
    archive: false,
    audio,
    unitsPerMeter: 16,
    pixelsPerUnit: 16,
    spriteFilter: 'nearest',
    assets: sources.map((s) => ({ id: s.id, source: s.name, path: `${s.kind}/${s.name}` })),
  })),
});

/** Compile real authoring sources and both pack codecs; no hand-built manifest is the positive oracle. */
export const compiledManifests = async (): Promise<readonly ManifestCase[]> => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-wire-'));
  try {
    const module = 'assets/module/quay/quay.ashfox';
    fs.cpSync(path.join(REPO, 'docs/showcase', module), path.join(root, module));
    const sources = copySources(root);
    const write = (name: string, body: string) =>
      fs.writeFileSync(
        path.join(root, 'assets/module/quay', name + '.ashfox'),
        `ashfox 1 module ${name} { ${body} }`,
      );
    const layer =
      'export layer tap { sound = "sfx.steps"; category = Impact; gain = 1; pitch = -10cents; concurrency = 2; }';
    write('layers', layer);
    const hits = `import "./layers.ashfox" as fx;
      budget { impact = 2; }
      footsteps blade { water = wood; reach_m = 0.05; intensity = 0.4; seed = 23; slack_ticks = 4; }
      response mute { sounds = silent; }
      response hit { sounds = [fx.tap]; effect = "fx.pulse"; hitstop_ticks = 2; flash = ((1,0.5,0),50,2); shake = (0.2,3); }
      impact blade { surface = stone; speeds_mps = [(0..4,mute,hit)]; }
      impact blade { surface = wood; speeds_mps = [(0..4,hit,mute)]; }`;
    const config = path.join(root, '.ashfoxworkspace');
    fs.writeFileSync(config, JSON.stringify(configuration(sources)));
    const build = () => compileNodeBundle(readSnapshot(config), 'game-wire-test');
    for (const [before, after, error] of [
      ['0..4', '0..2,mute,mute),(3..4', /contiguous/],
      ['0..4', '0..0', /increasing/],
      ['0..4', '0..4s', /plain/],
      ['fx.pulse', 'sfx.steps', /effect/],
      ['water = wood', 'water = lost', /missing water response/],
      ['intensity = 0.4', 'intensity = 1.1', /footstep policy/],
      ['impact = 2', 'impact = 1', /budget/],
      ['impact = 2', 'impact = 25', /budget/],
      ['[fx.tap]', '[]', /silence/],
      ['surface = wood', 'surface = stone', /Duplicate/],
      ['surface = wood', 'surface = wood; socket = (bed,foreign)', /Foreign rig socket/],
    ] as const) {
      write('hits', hits.replace(before, after));
      await assert.rejects(build(), error);
    }
    write('hits', hits);
    const bundle = await build();
    write('layers', layer.replace('gain = 1', 'gain = 0.5'));
    const changed = await build();
    const original = new Map(bundle.artifacts.map((a) => [a.path, a.bytes]));
    assert.deepEqual(
      changed.artifacts
        .filter(
          (a) =>
            a.path.startsWith('assets/wire_') &&
            !Buffer.from(a.bytes).equals(original.get(a.path)!),
        )
        .map((a) => a.path)
        .sort(),
      ['impacts', 'manifest'].map((id) => 'assets/wire_wav/game-assets/' + id + '.json'),
    );
    return ['wav', 'ogg'].map((audio) => {
      const file = bundle.artifacts.find(
        (a) => a.path === `assets/wire_${audio}/game-assets/manifest.json`,
      );
      assert.ok(file, `Compiler did not produce ${audio} manifest.json`);
      for (const a of bundle.artifacts.filter((a) => a.path.endsWith('/bed.glb'))) {
        const bed = Buffer.from(a.bytes);
        const gltf = bed.subarray(20, 20 + bed.readUInt32LE(12)).toString();
        assert.ok(!gltf.includes('"colliders"'));
      }
      const json = new TextDecoder().decode(file.bytes);
      const manifest = readGameAssetManifest(JSON.parse(json));
      const kiln = manifest.assets.find((a) => a.id === 'structure.kiln');
      assert.ok(
        kiln?.kind === 'structure' &&
          kiln.colliders.colliders.some((s) => s.shape === 'box' && s.bone === 'root'),
      );
      for (const [id, hands, hasOffhandGrip] of weapons) {
        const item = manifest.assets.find((a) => a.id === id);
        assert.ok(item?.kind === 'model');
        const path = `assets/wire_${audio}/game-assets/${item.model}`;
        const gltf = parseGlbJson<GltfDocument>(original.get(path)!);
        const root = gltf.extras!.ashfox!;
        const props = root.hooks!.meta.find((m) => m.id === 'weapon')!.props;
        assert.equal(props.hands, hands);
        assert.deepEqual(root.weapon, { ...props, twoHanded: hands === 2, hasOffhandGrip });
        const node = gltf.nodes[gltf.scenes[0]!.nodes[0]!]!;
        assert.deepEqual(node.extras!.ashfox!.weapon, root.weapon);
      }
      assert.deepEqual(
        new Set(manifest.assets.map((asset) => asset.id)),
        new Set(sources.map((s) => s.id)),
      );
      for (const id of ['bed', 'hull', 'box']) {
        const asset = manifest.assets.find((a) => a.id === id);
        assert.ok(asset?.kind === 'model' && asset.colliders);
        const space = asset.colliders.spaces?.[0];
        assert.ok(space);
        assert.equal(space.bone, id === 'bed' ? 'left' : 'root');
        assert.deepEqual(space.rotation, [0, 90, 0]);
        assert.deepEqual(space.origin, id === 'bed' ? [0.5, 0.125, 0.0625] : [0, 0.125, 0]);
        for (let x = -5; x < 5; x++)
          for (let y = 0; y < 5; y++)
            for (let z = -3; z < 3; z++) {
              const sample = [x + 0.5, y - 1.5, z + 0.5].map((v, i) => space.origin[i]! + v / 16);
              const solid: boolean = asset.colliders.colliders.some(
                (b) =>
                  b.bone === space.bone &&
                  b.shape === 'box' &&
                  sample.every((v, i) => v > b.min[i]! && v < b.max[i]!),
              );
              const side = Math.max(x, -x - 1);
              const end = id === 'box' && side < 3 && (z === -3 || z === 2);
              const wall = side === 3 || end || (side === 4 && y === 4 && id === 'hull');
              assert.equal(
                solid,
                y === 0 ? id !== 'hull' && side === 2 : y === 1 ? side < 4 : wall,
              );
            }
      }
      const wind = manifest.assets.find((asset) => asset.id === 'sfx.wind');
      assert.ok(wind?.kind === 'sound' && wind.variants.length > 0);
      assert.ok(
        wind.variants.every((variant) => variant.playback.kind === 'loop' && variant.stream),
      );
      return {
        label: `compiler-generated ${audio} pack`,
        json,
        read: (path: string) =>
          bundle.artifacts.find((a) => a.path === `assets/wire_${audio}/game-assets/${path}`)!
            .bytes,
      };
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};
