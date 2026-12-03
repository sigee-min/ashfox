import assert from 'node:assert/strict';
import path from 'node:path';
import {
  compileStructureUnits,
  parseStructureSource,
  type StructureSourceUnit,
} from '../../src/index';

const rel = (owner: string, spec: string): string =>
  path.posix.normalize(path.posix.join(path.posix.dirname(owner), spec));

const CHAPEL_SRC = `ashfox 1
structure chapel {
  size = (9b, 7b, 9b);
  palette {
    stone = "minecraft:stone_bricks";
    oak = "minecraft:oak_planks";
    glass = "minecraft:glass_pane";
  }
  floor main {
    y = 0b;
    height = 5b;
    room nave { from = (1b, 1b); size = (7b, 7b); kind = living; floor = oak; wall = stone; ceiling = oak; }
    facade nave.south {
      window { at = center; width = 1b; height = 2b; y_offset = 1b; glass = glass; stained_glass_color = "#e8a84a"; }
    }
  }
}`;

const COMPOUND_SRC = `ashfox 1
structure parish {
  import "./chapel.ashfox" as chapel_a;
  size = (13b, 8b, 13b);
  compound_place chapel_a { at = (2b, 0b, 2b); rotate = 90; }
}`;

const chapel = parseStructureSource(CHAPEL_SRC, 'chapel.ashfox');
const standalone = compileStructureUnits(
  'chapel.ashfox',
  new Map<string, StructureSourceUnit>([['chapel.ashfox', chapel]]),
  {},
  rel,
);
const childWindow = standalone.grid.openings.find((o) => o.kind === 'window');
assert.equal(childWindow?.stainedGlassColor, '#e8a84a');

const compound = compileStructureUnits(
  'parish.ashfox',
  new Map<string, StructureSourceUnit>([
    ['chapel.ashfox', chapel],
    ['parish.ashfox', parseStructureSource(COMPOUND_SRC, 'parish.ashfox')],
  ]),
  {},
  rel,
);
const mergedWindow = compound.grid.openings.find((o) => o.kind === 'window');
assert.ok(mergedWindow, 'compound must keep the child window opening');
assert.equal(mergedWindow.room, 'chapel_a.nave');
assert.equal(mergedWindow.wall, 'west');
assert.equal(
  mergedWindow.stainedGlassColor,
  '#e8a84a',
  'compound_place must keep the child opening stained glass color',
);
