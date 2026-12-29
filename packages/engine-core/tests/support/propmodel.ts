import assert from 'node:assert/strict';
import { compileDirectoryWorkspace } from './camera';
import { loadStdLibsCached, type DirectorySuccess } from './showcasecache';

/** Two small models a structure places: ground half extents and height in metres, and light. */
const SHAPES = {
  village_wall: { half: [0.75, 0.2], height: 1, lit: false },
  wall_lantern: { half: [0.25, 0.25], height: 0.75, lit: true },
} as const;
type Name = keyof typeof SHAPES;
const units = (metres: number) => Number((metres * 16).toFixed(4));
const finish = (name: string, lit: boolean) => `texture ${name} {
 density = 2; background = base; background_alpha = 255;
 ${lit ? 'render_mode = emissive; surface_role = prop_glass_glow;' : 'tone painterly; surface_role = prop_stone_cut;'}
 palette { rim = ramp(#faf1cc, ramps.warm); base = ramp(#40283b, ramps.warm); coat = ramp(${lit ? '#ffe37a' : '#84cfc8'}, ramps.metal); }
 ${name === 'body' ? 'chart brace { layout = box; fill = coat; grain = grains.soft; surface_role = prop_metal; pattern border { paint = base; width = 1px; edges = bottom; } pattern ao { strength = 0.4; radius = 1u; } } chart post { layout = box; fill = base; grain = grains.clustered; surface_role = prop_wood_plank; pattern border { paint = coat; width = 1px; edges = bottom; } pattern ao { strength = 0.35; radius = 0.6u; } }' : ''}
 chart ${name} { layout = box; fill = coat; grain = grains.soft; pattern gradient { to = base; axis = y; soft = 0.2; } pattern border { paint = rim; width = 1px; edges = bottom; } pattern ao { strength = 0.4; radius = 1u; } }
}`;

const markerPackage = {
  name: 'markers',
  root: 'assets/module/markers',
  manifest: {
    format: 'ashfox-package',
    version: 1,
    dependencies: [],
    entries: [],
    modules: [
      { subpath: './finish', path: 'finish.ashfox' },
      { subpath: './marker', path: 'marker.ashfox' },
    ],
  },
} as const;
const markerFile = () => {
  return {
    path: 'assets/module/markers/marker.ashfox',
    source: `ashfox 1
module marker {
  export resource R : rig_contract { joint root { parent = none; role = root; channels = (position, rotation, scale); } }
  export skeleton S : R { bind root { parent_origin = (0u, 0u, 0u); } }
  export resource Skin : surface_contract {
    chart body { layout = box; coverage = opaque; } chart brace { layout = box; coverage = opaque; } chart post { layout = box; coverage = opaque; }
    material = opaque; }
  export resource Tip : surface_contract { chart cap { layout = box; coverage = opaque; }
    material = opaque;
  }
  export component Marker { param tilt: degree; param w: unit; param span: unit; param d: unit; param h: unit; param cap_h: unit; param rail: unit; param inset: unit; param top: unit;
    requires rig skeleton: R;
    requires surface skin: Skin; requires surface tip: Tip;
    bind bone root to skeleton.root;
    geometry { bone root {
      cube foot { at = vec3(0u - w / 2, 0u, inset - d / 2); size = vec3(w,h / 2,d); surface = skin.body; }
      cube post { at = vec3(0u - w / 4,h / 2,inset - d / 4); size = vec3(w / 2,h / 2,d / 2); surface = skin.post; }
      cube brace { at = vec3(0u - w / 4 - rail,h / 2,inset - d / 4); size = vec3(rail,h / 2,d / 2); surface = skin.brace; mirror_x = right; pivot = vec3(0u - w / 4,h / 2,inset); rotate = (0deg,0deg,tilt); }
      cube cap { at = vec3(0u - span / 2,top - cap_h,inset - d / 2); size = vec3(span,cap_h,d); surface = tip.cap; }
    } }
  }
}`,
  };
};
const finishFile = () => ({
  path: 'assets/module/markers/finish.ashfox',
  source: `ashfox 1
module finish {
  import "./marker.ashfox" as shape;
  import "std/model/grain" as grains;
  import "std/core/palette/ramps" as ramps;
  export surface paint: shape.Skin {
    material = opaque;
    ${finish('body', false)}
  }
  export surface plain: shape.Tip { material = opaque; ${finish('cap', false)} }
  export surface glow: shape.Tip { material = opaque; ${finish('cap', true)} }
}`,
});
/** Sized to exercise bounds, mounting and emissive separation. */
const propSource = (id: Name): string => {
  const {
    half: [x, z],
    height,
    lit,
  } = SHAPES[id];
  const h = units(height);
  const span = 2 * Math.floor(units(x));
  const split = Math.floor(h * 0.375) * 2;
  const rail = Math.max(1, Math.floor(units(x) / 3));
  // Keep the outward lean within the footprint even for tall, narrow posts.
  const room = units(x) - span / 4 - rail;
  const tilt = Math.min(6, Math.floor((Math.atan2(room, split / 2) * 1800) / Math.PI) / 10);
  const wall = id === 'wall_lantern';
  return `ashfox 1
model ${id} {
  import "markers/marker" as fixture;
  import "markers/finish" as ink;
  settings { density = 16; forward = north; profile = prop; }
  skeleton = fixture.S;
  use marker : fixture.Marker { tilt = ${tilt}deg; rail = ${rail}u; inset = ${wall ? 0.5 : 0}u; w = ${span}u; span = ${span}u; d = ${2 * Math.floor(units(z)) - (wall ? 2 : 0)}u; h = ${split}u; cap_h = ${Math.ceil(h - split)}u; top = ${h}u;
    skeleton = fixture.R; skin = ink.paint; tip = ink.${lit ? 'glow' : 'plain'};
  }
}`;
};

type FixtureModelProduct = Extract<DirectorySuccess['products'][number], { kind: 'model' }>;

export const compileTestModels = (
  names: readonly Name[],
  material = 'material = opaque;',
): ReadonlyMap<string, FixtureModelProduct> => {
  const entries = names.map((name) => ({ name, path: `props/${name}.ashfox` }));
  const manifest = {
    format: 'ashfox-package',
    version: 1,
    dependencies: [{ name: 'markers' }],
    entries,
    modules: [],
  } as const;
  const cfg = JSON.stringify({
    libraries: [{ name: 'std' }],
    format: 'ashfox-workspace',
    version: 1,
    name: 'prop_fixture',
    packages: [{ name: 'models', root: 'assets/models', manifest }, markerPackage],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
  });
  const files = entries.map(({ name, path }) => ({
    path: `assets/models/${path}`,
    source: propSource(name),
  }));
  const finish = finishFile();
  finish.source = finish.source.replace('material = opaque;', material);
  files.push(markerFile(), finish);
  const res = compileDirectoryWorkspace(cfg, files, loadStdLibsCached());
  assert.equal(
    res.ok,
    true,
    `Model compile failed: ${JSON.stringify(res.ok ? [] : res.diagnostics)}`,
  );
  const map = new Map<string, FixtureModelProduct>();
  if (!res.ok) return map;
  for (const prod of res.products) {
    if (prod.kind === 'model') map.set(prod.entry.entryName, prod);
  }
  for (const name of names) assert.ok(map.has(name), `Missing compiled fixture model: ${name}`);
  return map;
};
