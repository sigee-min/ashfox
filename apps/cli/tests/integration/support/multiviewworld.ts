import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

export const KIT = `ashfox 1 module kit { import "std/world/surface/terrain" as ground;
  export terrain land { base = 7m; relief = 2m; sea = 0m; top = ground.GrassTopSurface; } }`;

export const WORLD = `ashfox 1
world multiview_probe {
  import "./kit.ashfox" as k;
  seed = 11;
  block = 1m;
  eye_above = 32m; travel = (128m, 128m); projection_scale = 76;
  terrain ground { preset = k.land; size = (64m, 64m); }
  preview east_wet { camera = perspective; at = (40m, 32m, 64m); target = (0m, 4m, 0m); size = (96, 64); weather = rain; wetness = 1; }
  preview east { camera = perspective; at = (40m, 32m, 64m); target = (0m, 4m, 0m); size = (96, 64); }
  preview west { camera = perspective; at = (-40m, 32m, 64m); target = (0m, 4m, 0m); size = (96, 64); camera { fov = 54; } }
  preview east_edge { camera = perspective; at = (36m, 12m, 0m); target = (44m, 12m, 0m); size = (96, 64); }
  preview west_edge { camera = perspective; at = (-36m, 12m, 0m); target = (-44m, 12m, 0m); size = (96, 64); }
  preview east_edge_again { camera = perspective; at = (37m, 12m, 0m); target = (45m, 12m, 0m); size = (96, 64); }
  preview top_map { camera = top; size = (96, 64); }
  preview invalid_weather { camera = top; wetness = 0; }
}
`;

// Nothing that builds this world reads a pixel of it: the ground beyond the bounds is left out.
const UNSEEN = WORLD.replace('projection_scale = 76', 'projection_scale = 1').replace(
  /(camera = perspective;[^\n]*?) size = \(96, 64\);/g,
  '$1',
);

/** The probe world with a second top view, and its kit, written under `root`. */
export const writeProbeWorld = (root: string): string => {
  const world = path.join(root, 'multiview_probe.ashfox');
  fs.writeFileSync(path.join(root, 'kit.ashfox'), KIT);
  const second = 'preview second_map { camera = top; size = (96, 64); }\n  preview top_map {';
  fs.writeFileSync(world, UNSEEN.replace('preview top_map {', second));
  return world;
};

export const parseLastErrorJson = (text: string) => {
  const line = text
    .trim()
    .split('\n')
    .reverse()
    .find((e) => e.startsWith('{'));
  assert.ok(line, `expected JSON diagnostic line in:\n${text}`);
  return JSON.parse(line) as {
    readonly ok: boolean;
    readonly error: { readonly code: string; readonly message: string };
  };
};
