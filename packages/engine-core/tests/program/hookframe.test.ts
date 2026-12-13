import assert from 'node:assert/strict';
import { exportStructureGltfResolved, type DirectoryFile } from '../../src/index';
import { compileDirectoryWorkspace } from '../support/camera';
import { parseHooksSource } from '../../src/hooks/index';
import { generateRuntimeSdk } from '../../src/sdk';
import { testStructureSource } from '../support/structuresource';

// #R6-1: vector literals keep their unit; one host table converts, mixed units are rejected.
const modelAt = (vec: string) =>
  parseHooksSource(`ashfox 1\nmodel m {\n  anchor a : std.entry { at = ${vec}; }\n}\n`, 'm.ashfox');
const blocks = modelAt('(1b, 0b, 0b)');
assert.deepEqual(blocks.diagnostics, []);
assert.deepEqual(blocks.unit.anchors[0]?.at, modelAt('(16u, 0u, 0u)').unit.anchors[0]?.at);
assert.deepEqual(blocks.unit.anchors[0]?.at, [16, 0, 0]);
assert.ok(modelAt('(1b, 2u, 0)').diagnostics.some((d) => d.code === 'hooks.mixed-unit'));
const structU = parseHooksSource(
  'ashfox 1\nstructure s {\n  anchor a : std.entry { at = (4u, 0u, 0u); }\n}\n',
  's.ashfox',
);
assert.ok(structU.diagnostics.some((d) => d.code === 'hooks.invalid-unit'));

// #R6-2/#R6-3: one centred structure frame and one socket resolver across every output.
const STRUCT = `ashfox 1
structure hut {
  density = 2; seed = 7; size = (9b, 6b, 9b);
  palette { stone = "minecraft:stone_bricks"; plank = "minecraft:oak_planks"; }
  floor ground {
    y = 0b; height = 4b;
    room cell {
      from = (1b, 1b); size = (7b, 6b);
      floor = plank; wall = stone; ceiling = plank;
      volume nook : std.hitbox { from = (0b, 0b, 0b); size = (2b, 2b, 2b); }
    }
  }
  anchor main_door : std.entry { room = cell; wall = south; normal = south; pool = "v:streets"; target = "road_join"; }
  zone yard : std.courtyard { from = (1b, 0b, 7b); to = (7b, 3b, 8b); enclosure = semi_open; shape = rect; pool = "yard"; }
  anchor side_door : std.entry { at = (8b, 1b, 4b); facing = east; pool = "v:streets"; target = "road_join"; }
}
`;

const MODEL = `ashfox 1
model knight {
  socket contract HelmSocket {
  }
  rig contract KnightRig {
    joint root { parent = none; role = root; channels = rotation; }
    joint head { parent = root; role = head; channels = rotation; }
    anchor crest_tip { joint = head; offset = (0u, 6u, 0u); }
    socket head_helm: HelmSocket {
      joint = head;
      capacity = one;
      frame { origin = (0u, 4u, 0u); x = (0, 0, -1); y = (0, 1, 0); z = (1, 0, 0); }
    }
  }
  skeleton KnightSkeleton implements KnightRig {
    bind root { parent_origin = (0u, 0u, 0u); }
    bind head { parent_origin = (0u, 10u, 0u); }
  }
  surface contract KnightSurface { chart helmet box { coverage = opaque; } chart body box { coverage = opaque; } material = opaque; }
  surface plate: KnightSurface {
    material = opaque;
    texture atlas {
      density = 2; background = shade; background_alpha = 255;
      palette { shade = #2b303a; steel = (#5c6678, #8d9bb0, #c8d4e6); }
      stamp pair { size = (4px, 2px); rect iris { x = 0px; y = 0px; width = 2px; height = 2px; mirror = x; fill = shade; } dot glint { at = (0px, 0px); mirror = x; fill = steel; } } chart body box { fill = steel; grain = soft; } chart helmet box { fill = steel; grain = soft; face north { stamp pair { face_role = eye; at = (2px, 3px); } } }
    }
  }
  component KnightBody {
    requires rig skeleton: KnightRig;
    requires surface skin: KnightSurface;
    bind bone root to skeleton.root;
    bind bone head to skeleton.head;
    geometry {
      bone root { cube torso { origin = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.body; } }
      bone head { cube skull { origin = (-2u, 4u, -2u); size = (4u, 4u, 4u); surface = skin.helmet; } }
    }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = KnightSkeleton;
  use KnightBody as model { skeleton = KnightRig; skin = plate; }
}
`;

const pkg = (name: string, root: string, entry: string) => ({
  name,
  root,
  manifest: {
    format: 'ashfox-package',
    version: 1,
    entries: [{ name: entry, path: `${entry}.ashfox` }],
    modules: [],
    dependencies: [],
  },
});

const config = JSON.stringify({
  format: 'ashfox-workspace',
  version: 2,
  name: 'hook-frame',
  packages: [
    pkg('structures', 'assets/structures', 'hut'),
    pkg('models', 'assets/models', 'knight'),
  ],
  include: ['assets/**/*.ashfox'],
  ignore: [],
  build: { directory: 'dist/build' },
  exports: [],
});

const files: DirectoryFile[] = [
  { path: 'assets/structures/hut.ashfox', source: STRUCT },
  { path: 'assets/models/knight.ashfox', source: MODEL },
];

const near = (a: readonly number[], b: readonly number[], what: string): void => {
  assert.equal(a.length, b.length, what);
  a.forEach((v, i) => assert.ok(Math.abs(v - b[i]!) < 1e-6, `${what}: ${a} vs ${b}`));
};

const main = async (): Promise<void> => {
  const ws = compileDirectoryWorkspace(config, files);
  if (!ws.ok) assert.fail(JSON.stringify(ws.diagnostics));
  const struct = ws.products.find((p) => p.kind === 'structure');
  const model = ws.products.find((p) => p.kind === 'model');
  assert.ok(struct?.kind === 'structure' && model?.kind === 'model');
  const product = struct.structure;
  const hooks = product.hooks!;
  const [w, , d] = product.grid.size;
  const cell = product.grid.rooms.find((r) => r.name === 'cell')!;

  // The room/wall entry without `at` is the south wall centre, not the room min corner.
  const mainDoor = hooks.anchors.find((a) => a.id === 'main_door')!;
  near(
    mainDoor.position,
    [
      Math.floor((cell.from[0] + cell.to[0]) / 2) + 0.5 - w / 2,
      cell.from[1] + 1,
      cell.to[2] + 0.5 - d / 2,
    ],
    'main_door at the south wall centre',
  );

  const bundle = await exportStructureGltfResolved(product, 'hut', testStructureSource('hut'));
  const glb = bundle.files.find((f) => f.path === 'hut.glb');
  assert.ok(glb?.kind === 'binary');
  const jsonLen = Buffer.from(glb.data).readUInt32LE(12);
  const gltf = JSON.parse(Buffer.from(glb.data.subarray(20, 20 + jsonLen)).toString('utf8')) as {
    nodes: { name?: string; translation?: number[] }[];
    extras: { ashfox: { hooks: typeof hooks } };
  };
  // Every socket anchor id agrees across .hooks.json, the glb node, its extras and .structure.json.
  assert.equal(product.playableMeta.sockets.length, 2);
  for (const socket of product.playableMeta.sockets) {
    const anchor = hooks.anchors.find((a) => a.id === socket.id)!;
    const node = gltf.nodes.find((n) => n.name === `anchor_${socket.id}`)!;
    const extra = gltf.extras.ashfox.hooks.anchors.find((a) => a.id === socket.id)!;
    near(anchor.position, socket.position, `${socket.id} hooks vs structure.json`);
    near(node.translation ?? [0, 0, 0], socket.position, `${socket.id} glb node`);
    near(extra.position, socket.position, `${socket.id} glb extras`);
  }
  // Volumes share the same centred frame as the anchors (room min corner minus half footprint).
  const nook = hooks.volumes.find((v) => v.id === 'nook')!;
  near(nook.min, [cell.from[0] - w / 2, cell.from[1], cell.from[2] - d / 2], 'nook min');
  near(hooks.zones.find((z) => z.id === 'yard')!.min, [1 - w / 2, 0, 7 - d / 2], 'yard min');
  assert.deepEqual(gltf.extras.ashfox.hooks.volumes, hooks.volumes);

  // #R6-4: rig anchors and sockets are exported as joint-parented hook frames.
  const mh = model.hooks!;
  const crest = mh.anchors.find((a) => a.id === 'crest_tip')!;
  assert.equal(crest.schema, 'rig.anchor');
  assert.equal(crest.bone, 'head');
  near(crest.position, [0, 16, 0], 'crest_tip in model space');
  const helm = mh.anchors.find((a) => a.id === 'head_helm')!;
  assert.equal(helm.schema, 'rig.socket');
  assert.equal(helm.props.contract, 'HelmSocket');
  near(helm.position, [0, 14, 0], 'head_helm origin');
  near(helm.rotation, [0, 90, 0], 'head_helm frame axes');

  // SDK mounts only on exported frames; unknown sockets fail instead of guessing a bone.
  const runtime = generateRuntimeSdk('three')[0]!.content;
  assert.ok(!runtime.includes('SOCKET_BONE_FALLBACKS'));
  assert.ok(runtime.includes('Unknown socket'));
};

const pending = main().catch((err) => {
  console.error(err);
  process.exit(1);
});
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (Array.isArray(bucket)) bucket.push(pending);
