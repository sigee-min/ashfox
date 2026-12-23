import { testFixtures, testFixture } from './fixtures';
export const WORLD_FAUNA_CLIPS = {
  chicken: ['walk', 'peck'],
  cow: ['walk', 'graze'],
  sheep: ['walk', 'graze'],
  flock_bird: ['glide', 'flap'],
} as const;
export const WORLD_VEHICLE_MODELS = {
  sedan: 'parked_sedan',
  taxi: 'urban_taxi',
  van: 'parked_van',
} as const;

const heightById: Readonly<Record<string, number>> = {
  village_lantern: 3.6,
  modern_streetlight: 5.16,
  town_signpost: 1.4375,
  war_banner: 2.5625,
  alarm_bell: 3.1875,
};
const luminous = new Set([
  'goblin_war_totem',
  'traffic_signal',
  'bus_shelter',
  'parked_sedan',
  'parked_van',
  'urban_taxi',
  'alley_pipes',
]);
const units = (metres: number) => Number((metres * 16).toFixed(4));
const finish = (name: string, lit: boolean, density: number) => `texture ${name} {
 density = ${density}; background = base; background_alpha = 255;
 ${lit ? 'render_mode = emissive; surface_role = prop_glass_glow;' : 'tone painterly; surface_role = prop_stone_cut;'}
 palette { rim = ramp(#faf1cc, warm); base = ramp(#40283b, warm); coat = ramp(${lit ? '#ffe37a' : '#84cfc8'}, metal); }
 ${name === 'body' ? 'chart brace { layout = box; fill = coat; grain = grains.soft; surface_role = prop_metal; pattern border { paint = base; width = 1px; edges = bottom; } pattern ao { strength = 0.4; radius = 1u; } } chart post { layout = box; fill = base; grain = grains.clustered; surface_role = prop_wood_plank; pattern border { paint = coat; width = 1px; edges = bottom; } pattern ao { strength = 0.35; radius = 0.6u; } }' : ''}
 chart ${name} { layout = box; fill = coat; grain = grains.soft; pattern gradient { to = base; axis = y; soft = 0.2; } pattern border { paint = rim; width = 1px; edges = bottom; } pattern ao { strength = 0.4; radius = 1u; } }
}`;

export const markerPackage = {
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
export const markerFile = () => {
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
export const finishFile = (models: readonly string[], density = 2) => {
  const tips = [...new Set(models.map(isLit))].map(
    (lit) =>
      `export surface ${lit ? 'glow' : 'plain'}: shape.Tip { material = opaque; ${finish('cap', lit, density)} }`,
  );
  return {
    path: 'assets/module/markers/finish.ashfox',
    source: `ashfox 1
module finish {
 import "./marker.ashfox" as shape;
 import "std/model/grain" as grains;
  export surface paint: shape.Skin {
    material = opaque;
    ${finish('body', false, density)}
  }
  ${tips.join('\n')}
}`,
  };
};

const isLit = (id: string) =>
  !!(Object.hasOwn(testFixtures, id) && testFixture(id).emitsLight) || luminous.has(id);
// Small source fixtures sized to exercise bounds, mounting and emissive separation.
export const propSource = (id: string, motions?: readonly string[]): string => {
  const spec = Object.hasOwn(testFixtures, id) ? testFixture(id) : undefined;
  const [x, z] = id === 'war_banner' ? [0.5, 0.2] : (spec?.half ?? [0.25, 0.25]);
  const mount = spec?.mountHeightM;
  const h = units(mount ? mount[1] - mount[0] : (heightById[id] ?? spec?.solidM ?? 1));
  const lit = isLit(id);
  const clips = motions ?? Object.entries(WORLD_FAUNA_CLIPS).find(([key]) => key === id)?.[1];
  const crowd = !!clips;

  // The wire sags in the middle. Only its thin upper strand reaches each insulator.
  const wire = id === 'utility_wire';
  const span = 2 * Math.floor(units(x));
  const split = wire
    ? Math.ceil(h - 2)
    : id === 'modern_streetlight'
      ? 78
      : Math.floor(h * 0.375) * 2;
  const rail = Math.max(1, Math.floor(units(x) / 3));
  // Keep the outward lean within the catalog footprint even for tall, narrow posts.
  const room = units(x) - span / 4 - rail;
  const tilt = Math.min(6, Math.floor((Math.atan2(room, split / 2) * 1800) / Math.PI) / 10);
  const cap = wire ? 2 : id === 'modern_streetlight' ? 5 : Math.ceil(h - split);
  return `ashfox 1
model ${id} {
  import "markers/marker" as fixture;
  import "markers/finish" as ink;
  settings { density = 16; forward = north; profile = prop; ${crowd ? 'crowd = true; crowd_fps = 15;' : ''} }
  ${
    crowd
      ? `${clips
          .map(
            (clip) => `motion ${clip} : fixture.R {
    duration = 1s; fps = 15; loop = loop;
    track root.rotation {
      key 0s = (0deg, 0deg, 0deg) linear;
      key 0.5s = (6deg, 0deg, 0deg) linear;
      key 1s = (0deg, 0deg, 0deg) linear;
    }
  }
  `,
          )
          .join('\n')}
  motions = [${clips.join(', ')}];`
      : ''
  }
  skeleton = fixture.S;
  use marker : fixture.Marker { tilt = ${tilt}deg; rail = ${rail}u; inset = ${id === 'wall_lantern' ? 0.5 : 0}u; w = ${wire ? span - 10 : span}u; span = ${span}u; d = ${2 * Math.floor(units(z)) - (id === 'wall_lantern' ? 2 : 0)}u; h = ${split}u; cap_h = ${cap}u; top = ${h}u;
    skeleton = fixture.R; skin = ink.paint; tip = ink.${lit ? 'glow' : 'plain'};
  }
}`;
};

export const fixtureModelPath = (id: string) =>
  `${Object.hasOwn(testFixtures, id) ? 'props' : 'livestock'}/${id}.ashfox`;
