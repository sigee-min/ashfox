import assert from 'node:assert/strict';
import {
  buildStructureBakedMesh,
  compileStructureUnits,
  parseStructureSource,
  type StructureProduct,
} from '../../src';
import type {
  BlockCatalog,
  BlockRecord,
  StructureCatalog,
} from '../../src/compiler/structure/tiles/catalog';
import type { TrimProfile } from '../../src/compiler/structure/trim/trimProfile';
import type { WorldSurface } from '../../src/compiler/surface/surfaces';
import type { RegisteredTile } from '../../src/compiler/world/contractWorldEnv';
import { sourceTable } from '../../src/export/targets/gltf/world/surfaceRegistry';
import { emitChunkArchFace } from '../../src/export/targets/gltf/world/worldArchTrims';
import { createTerrainMeshBuffers } from '../../src/export/targets/gltf/world/worldBuffer';
import { addSubVoxelLocal } from '../../src/export/targets/gltf/world/worldChunkVolume';
import { ensureChunkColumnScratch } from '../../src/export/targets/gltf/world/worldColumns';
import { appendOuterHorizonRings } from '../../src/export/targets/gltf/world/worldLodRing';
import { buildChunkVoxelVolume } from '../../src/export/targets/gltf/world/worldVolumeStamp';
import { emitWorldGlass } from '../../src/export/targets/gltf/world/worldWindows';
import { parseWorldSource } from '../../src/project/world';
import { compileWithStdLook, testStructureCatalog } from '../support/look';

const renameId = (id: string): string => `custom_${id}`;
const renameOpt = (id: string | undefined): string | undefined => (id ? renameId(id) : undefined);
const renameNull = (id: string | null): string | null => (id ? renameId(id) : null);
const renameOptNull = (id: string | null | undefined): string | null | undefined =>
  id ? renameId(id) : id;
const renameTile = (id: string): RegisteredTile => renameId(id) as RegisteredTile;

const renameFields = <T extends object>(obj: T, keys: readonly (keyof T)[]): T => {
  const out = { ...obj };
  for (const k of keys) {
    const v = out[k];
    if (typeof v === 'string') out[k] = renameId(v) as T[keyof T];
  }
  return out;
};

const renameTrimProfile = (p: TrimProfile): TrimProfile => ({
  ...renameFields(p, [
    'arch',
    'primaryTile',
    'bracketTile',
    'corbelTile',
    'archTile',
    'beltTile',
    'mullionTile',
  ]),
  accentTile: renameNull(p.accentTile),
  slots: {
    plinth: renameFields(p.slots.plinth, ['tile', 'capTile', 'revealTile']),
    frame: {
      ...renameFields(p.slots.frame, ['primaryTile', 'shoeTile', 'capitalTile', 'beltTile']),
      accentTile: p.slots.frame.accentTile ? renameId(p.slots.frame.accentTile) : null,
    },
    opening: {
      ...renameFields(p.slots.opening, [
        'paneTile',
        'jambTile',
        'headerTile',
        'keystoneTile',
        'sillTile',
        'mullionTile',
        'archTile',
      ]),
      accentTile: renameOptNull(p.slots.opening.accentTile),
    },
    canopy: renameFields(p.slots.canopy, ['roofTile', 'trimTile', 'bracketTile', 'accentTile']),
    crown: renameFields(p.slots.crown, [
      'ridgeBeamTile',
      'finialTile',
      'eaveTile',
      'bracketTile',
      'copingTile',
      'copingAccentTile',
    ]),
    details: renameFields(p.slots.details, [
      'pipeTile',
      'pipeBracketTile',
      'sconceFrameTile',
      'sconceGlowTile',
      'ventFrameTile',
      'ventGrilleTile',
    ]),
  },
});

const renameSurface = (s: WorldSurface): WorldSurface => ({
  ...s,
  id: renameId(s.id),
  value: {
    ...renameFields(s.value, ['side', 'opaque', 'pane_lod', 'border']),
    tiles: s.value.tiles.map(renameId),
    strata: s.value.strata?.map(renameId),
    leaf_blocks: s.value.leaf_blocks.map(renameId),
  },
});

const buildRenamedCatalog = (base: StructureCatalog): StructureCatalog => {
  const palettePrefixes = [...base.styles.values()].map(
    (s) => `${s.block_palette ?? s.architecture}_`,
  );
  const renameDefaultRole = (role: string): string =>
    palettePrefixes.some((p) => role.startsWith(p)) ? renameId(role) : role;
  const blocks = new Map<string, BlockRecord>();
  for (const [id, rec] of base.blocks) {
    const v = rec.value;
    blocks.set(renameId(id), {
      ...rec,
      id: renameId(rec.id),
      value: {
        ...renameFields(v, [
          'palette_key',
          'surface',
          'top',
          'bottom',
          'front',
          'lit_front',
          'panel',
          'window',
          'handle',
        ]),
        defaults: v.defaults.map(renameDefaultRole),
        boxes: v.boxes.map((b) => ({ ...b, surface: renameOpt(b.surface) })),
        alternate_boxes: v.alternate_boxes.map((b) => ({ ...b, surface: renameOpt(b.surface) })),
      },
    });
  }
  const styles = new Map(
    [...base.styles].map(([k, s]) => [
      renameId(k),
      {
        ...renameFields(s, [
          'architecture',
          'trim_profile',
          'block_palette',
          'primary_floor',
          'alternate_floor',
          'edge_tile',
          'wall_tile',
          'plinth_tile',
          'ceiling_tile',
          'timber',
          'bellows_tile',
        ]),
        furnishings: renameFields(s.furnishings, [
          'wood',
          'dark_wood',
          'trim',
          'metal',
          'stone',
          'fabric',
          'highlight_tile',
          'art',
          'display_tile',
        ]),
      },
    ]),
  );
  return {
    ...base,
    surfaces: base.surfaces.map(renameSurface),
    blocks: blocks as BlockCatalog,
    trim: {
      defaultArch: renameOpt(base.trim.defaultArch),
      profiles: Object.fromEntries(
        Object.entries(base.trim.profiles).map(([k, p]) => [renameId(k), renameTrimProfile(p)]),
      ),
      roomProfiles: Object.fromEntries(
        Object.entries(base.trim.roomProfiles).map(([k, v]) => [renameId(k), renameId(v)]),
      ),
    },
    styles,
    defaultInterior: renameOpt(base.defaultInterior),
    style(id: string) {
      const s = styles.get(id);
      if (!s) throw new Error(`Unknown renamed style ${id}`);
      return s;
    },
  };
};

const structureSource = (id: (name: string) => string): string => `ashfox 1
structure dual_theme_hall {
  density = 2; seed = 7; size = (20b, 18b, 12b);
  palette {
    wall = ${id('white_concrete')}; stone = ${id('stone_bricks')}; oak = ${id('oak_planks')};
    spruce = ${id('spruce_planks')}; brick = ${id('bricks')}; stair = ${id('spruce_stairs')};
    slab = ${id('spruce_slab')}; glass = ${id('glass_pane')}; door = ${id('oak_door')};
  }
  floor ground {
    at = 0b; height = 5b;
    room rustic_hall {
      from = (1b, 1b); size = (9b, 9b); kind = tavern; floor = oak; wall = wall; ceiling = spruce;
      interior {
        dna { arch = ${id('rustic')}; organic = 0.5; }
        architecture { floor_pattern = plank; baseboard = trim; wainscot = paneled; molding = timber_cornice; ceiling = beamed; }
        alcove hearth { kind = fireplace; wall = south; at = 2b; size = (3b, 3b); }
        drapery curtains { on = windows; pleats = 2; }
      }
    }
    room scifi_bay {
      from = (10b, 1b); size = (9b, 9b); kind = hall; floor = stone; wall = stone; ceiling = stone;
      interior {
        dna { arch = ${id('scifi')}; organic = 0; }
        architecture { floor_pattern = grate; baseboard = led_strip; wainscot = tech_ribbed; molding = neon_channel; ceiling = coffered; }
        alcove console_niche { kind = display; wall = north; at = 2b; size = (2b, 2b); }
        drapery cables { on = ceiling_span; }
      }
    }
    facade rustic_hall.north { door { at = 2b; size = (1b, 2b); block = door; } window { at = 4b; size = (2b, 2b); y_offset = 1b; glass = glass; } }
    facade rustic_hall.west { window { at = 3b; size = (2b, 2b); y_offset = 1b; glass = glass; } }
    facade scifi_bay.south { door { at = 4b; size = (1b, 2b); block = door; } window { at = 1b; size = (2b, 2b); y_offset = 1b; glass = glass; } }
    facade scifi_bay.east { window { at = 3b; size = (2b, 2b); y_offset = 1b; glass = glass; } }
  }
  roof {
    style = gable; axis = x; from = (1b, 6b, 1b); to = (18b, 12b, 9b);
    overhang = 1b; pitch = standard; stair = stair; ridge = slab; gable = wall;
    chimney { corner = nw; width = 1b; rise = 2b; block = brick; }
  }
}`;

const compileVariant = (catalog: StructureCatalog, id: (n: string) => string): StructureProduct =>
  compileStructureUnits(
    catalog,
    'dual_theme_hall.ashfox',
    new Map([
      [
        'dual_theme_hall.ashfox',
        parseStructureSource(structureSource(id), 'dual_theme_hall.ashfox'),
      ],
    ]),
    {},
    (owner) => owner,
  );

// AC 1: Compile both interior themes (rustic + scifi) on standard vs fully renamed custom catalog.
{
  const renamed = buildRenamedCatalog(testStructureCatalog);
  const stdProd = compileVariant(testStructureCatalog, (n) => n);
  const cusProd = compileVariant(renamed, renameId);
  assert.equal(stdProd.grid.interiors?.length, 2);
  assert.equal(cusProd.grid.interiors?.length, 2);
  const stdMesh = buildStructureBakedMesh(
    { id: 'std', surfaces: testStructureCatalog.surfaces },
    stdProd.grid,
    stdProd.lighting,
    {},
  );
  const cusMesh = buildStructureBakedMesh(
    { id: 'cus', surfaces: renamed.surfaces },
    cusProd.grid,
    cusProd.lighting,
    {},
  );
  const meshStats = (m: typeof stdMesh) => [
    m.trimCount,
    m.batches.length,
    m.batches.reduce((n, b) => n + b.positions.length / 3, 0),
    m.batches.reduce((n, b) => n + b.indices.length / 3, 0),
  ];
  assert.ok((cusMesh.trimCount ?? 0) > 0);
  assert.deepEqual(meshStats(cusMesh), meshStats(stdMesh));
  type InteriorRoom = NonNullable<StructureProduct['grid']['interiors']>[number];
  for (let i = 0; i < 2; i += 1) {
    const sr: InteriorRoom = stdProd.grid.interiors![i]!;
    const cr: InteriorRoom = cusProd.grid.interiors![i]!;
    assert.deepEqual(
      [
        cr.room_id,
        cr.ir.boxes.length,
        cr.ir.clear_path_cells,
        cr.ir.corbel_blocked_cells,
        cr.window_panes.length,
        cr.audit.passed,
        cr.audit.score,
      ],
      [
        sr.room_id,
        sr.ir.boxes.length,
        sr.ir.clear_path_cells,
        sr.ir.corbel_blocked_cells,
        sr.window_panes.length,
        sr.audit.passed,
        sr.audit.score,
      ],
    );
    for (let p = 0; p < sr.window_panes.length; p += 1) {
      assert.deepEqual(
        [
          cr.window_panes[p]!.box.from_16,
          cr.window_panes[p]!.box.to_16,
          cr.window_panes[p]!.box.tile_id,
        ],
        [
          sr.window_panes[p]!.box.from_16,
          sr.window_panes[p]!.box.to_16,
          renameId(sr.window_panes[p]!.box.tile_id),
        ],
      );
    }
    for (let b = 0; b < sr.ir.boxes.length; b += 1) {
      const [sb, cb] = [sr.ir.boxes[b]!, cr.ir.boxes[b]!];
      assert.deepEqual(
        [
          cb.id,
          cb.from_16,
          cb.to_16,
          cb.layer,
          cb.collides,
          cb.fixture,
          cb.semantic_tag,
          cb.tile_id,
        ],
        [
          sb.id,
          sb.from_16,
          sb.to_16,
          sb.layer,
          sb.collides,
          sb.fixture,
          sb.semantic_tag,
          renameId(sb.tile_id),
        ],
      );
    }
  }
  assert.deepEqual(
    [
      cusProd.audit.passed,
      cusProd.audit.score,
      cusProd.audit.hardGates.map((g) => [g.id, g.passed]),
      cusProd.audit.pillars.map((p) => [p.id, p.score]),
    ],
    [
      stdProd.audit.passed,
      stdProd.audit.score,
      stdProd.audit.hardGates.map((g) => [g.id, g.passed]),
      stdProd.audit.pillars.map((p) => [p.id, p.score]),
    ],
  );
}

// AC 2: World exports (worldLodRing, worldWindows, worldArchTrims) under renamed custom IDs.
{
  const stdWorld = compileWithStdLook(
    parseWorldSource(
      `ashfox 1\nworld renamed_horizon {\n  terrain { size = 128u; chunk_size = 64u; seed = 5; }\n  region ridge { landform = island; at = (0, 0); radius = 56; elevation = 26; climate = temperate; }\n}`,
      'renamed_horizon.ashfox',
    ),
  );
  const customWorld = {
    ...stdWorld,
    surfaces: stdWorld.surfaces.map(renameSurface),
    heightfield: {
      ...stdWorld.heightfield,
      biomeProfiles: stdWorld.heightfield.biomeProfiles.map((b) => ({
        ...b,
        id: renameId(b.id),
        base: renameTile(b.base),
        strata: b.strata?.map(renameTile),
      })),
    },
  };
  const emptyTarget = () => ({
    positions: [] as number[],
    normals: [] as number[],
    indices: [] as number[],
    entries: [] as number[],
    water: { ...createTerrainMeshBuffers(), colors: [], depth: [], cascade: [] },
  });
  const [stdDst, cusDst] = [emptyTarget(), emptyTarget()];
  appendOuterHorizonRings(stdWorld, stdDst);
  appendOuterHorizonRings(customWorld, cusDst);
  assert.ok(cusDst.positions.length > 0 && cusDst.entries.length > 0);
  assert.deepEqual([cusDst.positions, cusDst.entries], [stdDst.positions, stdDst.entries]);

  const cusTable = sourceTable(customWorld);
  const [glassLayer, frameLayer, glowLayer] = [
    cusTable.index(renameId('glass')),
    cusTable.index(renameId('timber_trim')),
    cusTable.index(renameId('window_glow')),
  ];
  const baseVol = buildChunkVoxelVolume(
    stdWorld,
    ensureChunkColumnScratch(null, 18 * 18),
    0,
    0,
    16,
    1,
    1,
    { minY: 0, maxY: 16 },
  );
  const makeVol = (withFrame: boolean) => {
    const vol = { ...baseVol, surface: cusTable, subVoxels: [], subMap: new Map() };
    addSubVoxelLocal(vol, {
      x: 4,
      y: 4,
      z: 4,
      kind: 'pane',
      layer: glassLayer,
      ...(withFrame ? { frameLayer } : {}),
      facing: 0,
      half: 'bottom',
      connMask: 0,
    });
    return vol;
  };
  const [terrain, glass] = [createTerrainMeshBuffers(), createTerrainMeshBuffers()];
  emitWorldGlass(makeVol(true), terrain, glass);
  assert.ok(
    terrain.positions.length > 0 &&
      glass.positions.length > 0 &&
      terrain.uv1 &&
      terrain.uv1.length > 0,
  );
  for (let i = 1; i < terrain.uv1.length; i += 2) {
    assert.equal(Math.round(terrain.uv1[i]! * 255), frameLayer);
  }
  assert.throws(
    () => emitWorldGlass(makeVol(false), createTerrainMeshBuffers(), createTerrainMeshBuffers()),
    /Missing resolved window frameLayer/,
  );
  assert.equal(cusTable.records[glowLayer]?.value.finish, 'emissive_glass');
  const trimWin = createTerrainMeshBuffers();
  assert.equal(
    emitChunkArchFace(trimWin, glowLayer, [2, 2, 2], [3, 3, 2.25], 'south', {
      minX: 0,
      maxX: 16,
      minZ: 0,
      maxZ: 16,
    }),
    true,
  );
  assert.ok(trimWin.positions.length > 0 && Math.round(trimWin.uv1![1]! * 255) === glowLayer);
}

console.log('ashfox theme hardcut invariance tests ok');
