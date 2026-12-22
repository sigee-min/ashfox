import { kitReferences } from '../../../../../packages/engine-core/src/compiler/world/dressing/kits';
import { testKits } from '../../../../../packages/engine-core/tests/support/fixtures';
import { treeSource, kitSource } from '../../../../../packages/engine-core/tests/support/stamps';
import assert from 'node:assert/strict';
import path from 'node:path';
import { resolveWorkspaceImport } from '../../../../../packages/engine-core/src/project/directory/closure';
import { testModelWorkspace } from '../../../../../packages/engine-core/tests/support/propbundle';
import { writeFiles } from './observecheck';

const townKits = [...testKits.keys()].filter((k) =>
  k.startsWith('library/std/world/dressing/kits.ashfox#'),
);
const props = testModelWorkspace([
  ...kitReferences(testKits, townKits).fixtures,
  'chicken',
  'flock_bird',
]);
const standalonePropPaths = new Map(
  props.files.map(({ path: sourcePath }) => [
    sourcePath,
    `assets/models/${path.posix.basename(sourcePath)}`,
  ]),
);
assert.equal(new Set(standalonePropPaths.values()).size, props.files.length);
const propImports = props.entries.map(
  ({ name, path: entryPath }) =>
    `  import "${path.posix.relative('assets/worlds', standalonePropPaths.get(entryPath)!)}" as ${name};`,
);

const worldFixture = (chunkSize: number) => `ashfox 1
world greenvale {
  import "../structures/tavern.ashfox" as tavern;
${propImports.join('\n')}
  import "../structures/trees/scots_pine.ashfox" as scots_pine;
  import "../structures/civil/bridge_arch.ashfox" as bridge_arch;
  terrain {
    size = ${2 * chunkSize}u;
    chunk_size = ${chunkSize}u;
    streaming = true;
    sea_level = 0;
    ocean_floor = -16;
    seed = 7;
    erosion { hydraulic = 0.45; thermal = 0.3; }
    hydrology { rivers = 2; lakes = true; }
  }
  preview perspective {
    camera = perspective;
    azimuth = 25;
    elevation = 30;
    zoom = 1.1;
    size = (320, 200);
  }
  preview rear {
    camera = perspective;
    azimuth = 205;
    elevation = 30;
    zoom = 1.1;
    size = (320, 200);
  }
  preview top_wide {
    camera = top;
    size = (320, 200);
  }
  preview front_view {
    camera = front;
    size = (160, 100);
  }
  preview back_view {
    camera = back;
    size = (160, 100);
  }
  preview trans_view {
    camera = perspective;
    background = transparent;
    size = (160, 100);
    weather = rain;
    wetness = 0.6;
    rain = 0.8;
  }
  region valley {
    landform = alpine_valley;
    at = (0, 0);
    radius = 58;
    elevation = 64;
    climate = temperate;
    blend = 14;
  }
  settlement town {
    at = (-20, 16);
    radius = 14;
    safe_zone = 18;
    flatten { falloff_radius = 8; }
    plan = main_street;
    center = none;
    dressing = low;
    infill = false;
    buildings {
      use north_inn : tavern { offset = (0.5, 0, 0.5); facing = south; }
    }
  }
  road king_road {
    from = town;
    to = (26, -18);
    width = 4;
    max_slope = 0.28;
    surface = cobble;
  }
  bridge valley_arch {
    on = king_road;
    at = (-35.4, -35.5);
    span = 12;
    width = 4;
    style = arch;
  }
  scatter pines {
    asset = scots_pine;
    biome = [temperate_forest, temperate_grass];
    density = 0.08;
    min_spacing = 8;
    avoid = [settlements, roads, water, cliffs];
  }
}`;

/** Writes the greenvale world, its tavern and its imported fixture assets under `temp`. */
export const writeGreenvaleWorkspace = (temp: string, chunkSize = 64): string => {
  const files: Record<string, string> = {
    'assets/worlds/greenvale.ashfox': worldFixture(chunkSize),
    'assets/structures/tavern.ashfox':
      'ashfox 1\nstructure tavern {\n  import "std/structure/arch/medieval" as arch;\n  size = (9b, 6b, 7b);\n  palette { stone = stone_bricks; }\n  box { from = (0b, 0b, 0b); to = (8b, 0b, 6b); block = stone; }\n  place arch.StoneArchway { at = (1b, 1b, 1b); }\n}\n',
    'assets/structures/trees/scots_pine.ashfox': treeSource('scots_pine')
      .replace(
        'traits { tags = [tree]; }',
        'import "std/structure/tree/palette" as wood; traits { tags = [tree]; }',
      )
      .replace('conifer_leaves', 'wood.Spruce.leaves'),
    'assets/structures/civil/bridge_arch.ashfox': kitSource('bridge_arch'),
  };
  for (const file of props.files) {
    files[standalonePropPaths.get(file.path)!] = file.source.replace(
      /(\bimport\s+)"([^"]+)"/g,
      (statement, prefix, spec) => {
        const target = resolveWorkspaceImport(props.packages, file.path, spec, true);
        const localTarget = target && standalonePropPaths.get(target);
        return localTarget ? `${prefix}"./${path.posix.basename(localTarget)}"` : statement;
      },
    );
  }
  writeFiles(temp, files);
  return path.join(temp, 'assets/worlds/greenvale.ashfox');
};

export const isPngBytes = (bytes: Buffer): boolean =>
  bytes.length > 8 &&
  bytes[0] === 0x89 &&
  bytes[1] === 0x50 &&
  bytes[2] === 0x4e &&
  bytes[3] === 0x47;
