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
import { parseWorldSource } from '../../src/project/world';
import { createTerrainMeshBuffers } from '../../src/export/targets/gltf/world/worldBuffer';
import { appendOuterHorizonRings } from '../../src/export/targets/gltf/world/worldLodRing';
import { sourceTable } from '../../src/export/targets/gltf/world/surfaceRegistry';
import { emitWorldGlass } from '../../src/export/targets/gltf/world/worldWindows';
import { emitChunkArchFace } from '../../src/export/targets/gltf/world/worldArchTrims';
import { addSubVoxelLocal } from '../../src/export/targets/gltf/world/worldChunkVolume';
import { buildChunkVoxelVolume } from '../../src/export/targets/gltf/world/worldVolumeStamp';
import { ensureChunkColumnScratch } from '../../src/export/targets/gltf/world/worldColumns';
import { compileWithStdLook, testStructureCatalog } from '../support/look';
import type { RegisteredTile } from '../../src/compiler/world/contractWorldEnv';

const renameId = (id: string): string => `custom_${id}`;
const renameOpt = (id: string | undefined): string | undefined => (id ? renameId(id) : undefined);
const renameNull = (id: string | null): string | null => (id ? renameId(id) : null);
const renameOptNull = (id: string | null | undefined): string | null | undefined =>
  id ? renameId(id) : id;
const renameTile = (id: string): RegisteredTile => renameId(id) as RegisteredTile;

const renameTrimProfile = (p: TrimProfile): TrimProfile => ({
  ...p,
  arch: renameId(p.arch),
  primaryTile: renameId(p.primaryTile),
  bracketTile: renameId(p.bracketTile),
  corbelTile: renameId(p.corbelTile),
  archTile: renameId(p.archTile),
  beltTile: renameId(p.beltTile),
  accentTile: renameNull(p.accentTile),
  mullionTile: renameId(p.mullionTile),
  slots: {
    plinth: {
      ...p.slots.plinth,
      tile: renameId(p.slots.plinth.tile),
      capTile: renameId(p.slots.plinth.capTile),
      ...(p.slots.plinth.revealTile ? { revealTile: renameId(p.slots.plinth.revealTile) } : {}),
    },
    frame: {
      ...p.slots.frame,
      primaryTile: renameId(p.slots.frame.primaryTile),
      shoeTile: renameId(p.slots.frame.shoeTile),
      capitalTile: renameId(p.slots.frame.capitalTile),
      accentTile: p.slots.frame.accentTile ? renameId(p.slots.frame.accentTile) : null,
      beltTile: renameId(p.slots.frame.beltTile),
    },
    opening: {
      ...p.slots.opening,
      paneTile: renameId(p.slots.opening.paneTile),
      jambTile: renameId(p.slots.opening.jambTile),
      headerTile: renameId(p.slots.opening.headerTile),
      keystoneTile: renameId(p.slots.opening.keystoneTile),
      sillTile: renameId(p.slots.opening.sillTile),
      mullionTile: renameId(p.slots.opening.mullionTile),
      archTile: renameId(p.slots.opening.archTile),
      accentTile: renameOptNull(p.slots.opening.accentTile),
    },
    canopy: {
      ...p.slots.canopy,
      roofTile: renameId(p.slots.canopy.roofTile),
      trimTile: renameId(p.slots.canopy.trimTile),
      bracketTile: renameId(p.slots.canopy.bracketTile),
      ...(p.slots.canopy.accentTile ? { accentTile: renameId(p.slots.canopy.accentTile) } : {}),
    },
    crown: {
      ...p.slots.crown,
      ridgeBeamTile: renameId(p.slots.crown.ridgeBeamTile),
      finialTile: renameId(p.slots.crown.finialTile),
      eaveTile: renameId(p.slots.crown.eaveTile),
      bracketTile: renameId(p.slots.crown.bracketTile),
      copingTile: renameId(p.slots.crown.copingTile),
      copingAccentTile: renameId(p.slots.crown.copingAccentTile),
    },
    details: {
      pipeTile: renameId(p.slots.details.pipeTile),
      pipeBracketTile: renameId(p.slots.details.pipeBracketTile),
      sconceFrameTile: renameId(p.slots.details.sconceFrameTile),
      sconceGlowTile: renameId(p.slots.details.sconceGlowTile),
      ventFrameTile: renameId(p.slots.details.ventFrameTile),
      ventGrilleTile: renameId(p.slots.details.ventGrilleTile),
    },
  },
});

import type { WorldSurface } from '../../src/compiler/surface/surfaces';

const renameSurface = (s: WorldSurface): WorldSurface => ({
  ...s,
  id: renameId(s.id),
  value: {
    ...s.value,
    tiles: s.value.tiles.map(renameId),
    side: renameOpt(s.value.side),
    opaque: renameOpt(s.value.opaque),
    pane_lod: renameOpt(s.value.pane_lod),
    border: renameOpt(s.value.border),
    strata: s.value.strata?.map(renameId),
    leaf_blocks: s.value.leaf_blocks.map(renameId),
  },
});

const buildRenamedCatalog = (base: StructureCatalog): StructureCatalog => {
  const surfaces = base.surfaces.map(renameSurface);

  const palettePrefixes = new Set(
    [...base.styles.values()].map((s) => `${s.block_palette ?? s.architecture}_`),
  );
  const renameDefaultRole = (role: string): string => {
    for (const prefix of palettePrefixes) {
      if (role.startsWith(prefix)) return renameId(role);
    }
    return role;
  };
  const blocks = new Map<string, BlockRecord>();
  for (const [id, rec] of base.blocks) {
    const v = rec.value;
    const renamedId = renameId(id);
    blocks.set(renamedId, {
      ...rec,
      id: renameId(rec.id),
      value: {
        ...v,
        palette_key: renameOpt(v.palette_key),
        defaults: v.defaults.map(renameDefaultRole),
        surface: renameId(v.surface),
        top: renameOpt(v.top),
        bottom: renameOpt(v.bottom),
        front: renameOpt(v.front),
        lit_front: renameOpt(v.lit_front),
        panel: renameOpt(v.panel),
        window: renameOpt(v.window),
        handle: renameOpt(v.handle),
        boxes: v.boxes.map((b) => ({ ...b, surface: renameOpt(b.surface) })),
        alternate_boxes: v.alternate_boxes.map((b) => ({
          ...b,
          surface: renameOpt(b.surface),
        })),
      },
    });
  }

  const profiles = Object.fromEntries(
    Object.entries(base.trim.profiles).map(([k, p]) => [renameId(k), renameTrimProfile(p)]),
  );
  const roomProfiles = Object.fromEntries(
    Object.entries(base.trim.roomProfiles).map(([k, v]) => [renameId(k), renameId(v)]),
  );
  const styles = new Map(
    [...base.styles].map(([k, s]) => [
      renameId(k),
      {
        ...s,
        architecture: renameId(s.architecture),
        trim_profile: renameId(s.trim_profile),
        block_palette: renameOpt(s.block_palette),
        primary_floor: renameId(s.primary_floor),
        alternate_floor: renameId(s.alternate_floor),
        edge_tile: renameId(s.edge_tile),
        wall_tile: renameId(s.wall_tile),
        plinth_tile: renameId(s.plinth_tile),
        ceiling_tile: renameId(s.ceiling_tile),
        timber: renameId(s.timber),
        bellows_tile: renameOpt(s.bellows_tile),
        furnishings: {
          ...s.furnishings,
          wood: renameId(s.furnishings.wood),
          dark_wood: renameId(s.furnishings.dark_wood),
          trim: renameId(s.furnishings.trim),
          metal: renameId(s.furnishings.metal),
          stone: renameId(s.furnishings.stone),
          fabric: renameId(s.furnishings.fabric),
          highlight_tile: renameId(s.furnishings.highlight_tile),
          art: renameId(s.furnishings.art),
          display_tile: renameId(s.furnishings.display_tile),
        },
      },
    ]),
  );

  return {
    ...base,
    surfaces,
    blocks: blocks as BlockCatalog,
    trim: {
      defaultArch: renameOpt(base.trim.defaultArch),
      profiles,
      roomProfiles,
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
    wall = ${id('white_concrete')};
    stone = ${id('stone_bricks')};
    oak = ${id('oak_planks')};
    spruce = ${id('spruce_planks')};
    brick = ${id('bricks')};
    stair = ${id('spruce_stairs')};
    slab = ${id('spruce_slab')};
    glass = ${id('glass_pane')};
    door = ${id('oak_door')};
  }
  floor ground {
    at = 0b; height = 5b;
    room rustic_hall {
      from = (1b, 1b); size = (9b, 9b); kind = tavern;
      floor = oak; wall = wall; ceiling = spruce;
      interior {
        dna { arch = ${id('rustic')}; organic = 0.5; }
        architecture { floor_pattern = plank; baseboard = trim; wainscot = paneled; molding = timber_cornice; ceiling = beamed; }
        alcove hearth { kind = fireplace; wall = south; at = 2b; size = (3b, 3b); }
        drapery curtains { on = windows; pleats = 2; }
      }
    }
    room scifi_bay {
      from = (10b, 1b); size = (9b, 9b); kind = hall;
      floor = stone; wall = stone; ceiling = stone;
      interior {
        dna { arch = ${id('scifi')}; organic = 0; }
        architecture { floor_pattern = grate; baseboard = led_strip; wainscot = tech_ribbed; molding = neon_channel; ceiling = coffered; }
        alcove console_niche { kind = display; wall = north; at = 2b; size = (2b, 2b); }
        drapery cables { on = ceiling_span; }
      }
    }
    facade rustic_hall.north {
      door { at = 2b; size = (1b, 2b); block = door; }
      window { at = 4b; size = (2b, 2b); y_offset = 1b; glass = glass; }
    }
    facade rustic_hall.west {
      window { at = 3b; size = (2b, 2b); y_offset = 1b; glass = glass; }
    }
    facade scifi_bay.south {
      door { at = 4b; size = (1b, 2b); block = door; }
      window { at = 1b; size = (2b, 2b); y_offset = 1b; glass = glass; }
    }
    facade scifi_bay.east {
      window { at = 3b; size = (2b, 2b); y_offset = 1b; glass = glass; }
    }
  }
  roof {
    style = gable; axis = x; from = (1b, 6b, 1b); to = (18b, 12b, 9b);
    overhang = 1b; pitch = standard; stair = stair; ridge = slab; gable = wall;
    chimney { corner = nw; width = 1b; rise = 2b; block = brick; }
  }
}`;

const compileVariant = (
  catalog: StructureCatalog,
  id: (name: string) => string,
): StructureProduct => {
  const file = 'dual_theme_hall.ashfox';
  return compileStructureUnits(
    catalog,
    file,
    new Map([[file, parseStructureSource(structureSource(id), file)]]),
    {},
    (owner) => owner,
  );
};

// AC 1: Compile both interior themes (rustic + scifi) on standard vs fully renamed custom catalog.
{
  const renamed = buildRenamedCatalog(testStructureCatalog);
  const stdProd = compileVariant(testStructureCatalog, (n) => n);
  const cusProd = compileVariant(renamed, renameId);

  assert.equal(stdProd.grid.interiors?.length, 2);
  assert.equal(cusProd.grid.interiors?.length, 2);

  // Baked exterior + trim + interior mesh geometry invariance.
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
  assert.equal(cusMesh.trimCount, stdMesh.trimCount, 'trim count invariant under ID renaming');
  assert.ok((cusMesh.trimCount ?? 0) > 0, 'structure emits exterior/gable/chimney/sill trim');
  assert.equal(cusMesh.batches.length, stdMesh.batches.length, 'mesh batch count invariant');
  const meshVerts = (m: typeof stdMesh) =>
    m.batches.reduce((n, b) => n + b.positions.length / 3, 0);
  const meshTris = (m: typeof stdMesh) => m.batches.reduce((n, b) => n + b.indices.length / 3, 0);
  assert.equal(meshVerts(cusMesh), meshVerts(stdMesh), 'mesh vertex count invariant');
  assert.equal(meshTris(cusMesh), meshTris(stdMesh), 'mesh triangle count invariant');

  // Interior geometry, collision, openings, and tile bijection invariance across both themes.
  const stdInteriors = stdProd.grid.interiors!;
  const cusInteriors = cusProd.grid.interiors!;
  for (let i = 0; i < 2; i += 1) {
    const sr = stdInteriors[i]!;
    const cr = cusInteriors[i]!;
    assert.equal(cr.room_id, sr.room_id);
    assert.equal(cr.ir.boxes.length, sr.ir.boxes.length, `${sr.room_id} box count`);
    assert.deepEqual(cr.ir.clear_path_cells, sr.ir.clear_path_cells, `${sr.room_id} collision BFS`);
    assert.deepEqual(
      cr.ir.corbel_blocked_cells,
      sr.ir.corbel_blocked_cells,
      `${sr.room_id} corbel blockers`,
    );
    assert.equal(cr.window_panes.length, sr.window_panes.length, `${sr.room_id} window panes`);
    for (let p = 0; p < sr.window_panes.length; p += 1) {
      assert.deepEqual(cr.window_panes[p]!.box.from_16, sr.window_panes[p]!.box.from_16);
      assert.deepEqual(cr.window_panes[p]!.box.to_16, sr.window_panes[p]!.box.to_16);
      assert.equal(cr.window_panes[p]!.box.tile_id, renameId(sr.window_panes[p]!.box.tile_id));
    }
    for (let b = 0; b < sr.ir.boxes.length; b += 1) {
      const sb = sr.ir.boxes[b]!;
      const cb = cr.ir.boxes[b]!;
      assert.equal(cb.id, sb.id);
      assert.deepEqual(cb.from_16, sb.from_16);
      assert.deepEqual(cb.to_16, sb.to_16);
      assert.equal(cb.layer, sb.layer);
      assert.equal(cb.collides, sb.collides);
      assert.equal(cb.fixture, sb.fixture);
      assert.equal(cb.semantic_tag, sb.semantic_tag);
      assert.equal(cb.tile_id, renameId(sb.tile_id));
    }
    assert.equal(cr.audit.passed, sr.audit.passed, `${sr.room_id} room audit passed`);
    assert.equal(cr.audit.score, sr.audit.score, `${sr.room_id} room audit score`);
  }

  // Structure-level audit, pillars, and blank-wall metrics invariance.
  assert.equal(cusProd.audit.passed, stdProd.audit.passed, 'structure audit passed invariant');
  assert.equal(cusProd.audit.score, stdProd.audit.score, 'structure audit score invariant');
  assert.deepEqual(
    cusProd.audit.hardGates.map((g) => [g.id, g.passed]),
    stdProd.audit.hardGates.map((g) => [g.id, g.passed]),
    'structure hard gates invariant',
  );
  assert.deepEqual(
    cusProd.audit.pillars.map((p) => [p.id, p.score]),
    stdProd.audit.pillars.map((p) => [p.id, p.score]),
    'structure audit pillars invariant under ID renaming',
  );
}

// AC 2: World exports (worldLodRing, worldWindows, worldArchTrims) under renamed custom IDs.
{
  const stdWorld = compileWithStdLook(
    parseWorldSource(
      `ashfox 1
world renamed_horizon {
  terrain { size = 128u; chunk_size = 64u; seed = 5; }
  region ridge { landform = island; at = (0, 0); radius = 56; elevation = 26; climate = temperate; }
}`,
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

  // Outer horizon rings preserve exact geometry and surface slot indices under custom IDs.
  const emptyTarget = () => ({
    positions: [] as number[],
    normals: [] as number[],
    indices: [] as number[],
    entries: [] as number[],
    water: {
      ...createTerrainMeshBuffers(),
      colors: [],
      depth: [],
      cascade: [],
    },
  });
  const stdDst = emptyTarget();
  const cusDst = emptyTarget();
  appendOuterHorizonRings(stdWorld, stdDst);
  appendOuterHorizonRings(customWorld, cusDst);
  assert.ok(cusDst.positions.length > 0 && cusDst.entries.length > 0);
  assert.deepEqual(cusDst.positions, stdDst.positions, 'outer ring positions invariant');
  assert.deepEqual(cusDst.entries, stdDst.entries, 'outer ring surface slots invariant');

  // worldWindows recognizes glazing purely via surface paneLod traits and fails closed without frameLayer.
  const cusTable = sourceTable(customWorld);
  const glassLayer = cusTable.index(renameId('glass'));
  const frameLayer = cusTable.index(renameId('timber_trim'));
  const scratch = ensureChunkColumnScratch(null, 18 * 18);
  const baseVol = buildChunkVoxelVolume(stdWorld, scratch, 0, 0, 16, 1, 1, {
    minY: 0,
    maxY: 16,
  });
  const vol = {
    ...baseVol,
    surface: cusTable,
    subVoxels: [],
    subMap: new Map(),
  };
  addSubVoxelLocal(vol, {
    x: 4,
    y: 4,
    z: 4,
    kind: 'pane',
    layer: glassLayer,
    frameLayer,
    facing: 0,
    half: 'bottom',
    connMask: 0,
  });
  const terrain = createTerrainMeshBuffers();
  const glass = createTerrainMeshBuffers();
  emitWorldGlass(vol, terrain, glass);
  assert.ok(terrain.positions.length > 0, 'renamed glazing emits frame/mullions using frameLayer');
  assert.ok(glass.positions.length > 0, 'renamed glazing emits glass quads');
  assert.ok(terrain.uv1 && terrain.uv1.length > 0);
  for (let i = 1; i < terrain.uv1.length; i += 2) {
    assert.equal(
      Math.round(terrain.uv1[i]! * 255),
      frameLayer,
      'mullions bind strictly to resolved frameLayer',
    );
  }

  // Missing frameLayer fails closed.
  const badVol = {
    ...baseVol,
    surface: cusTable,
    subVoxels: [],
    subMap: new Map(),
  };
  addSubVoxelLocal(badVol, {
    x: 4,
    y: 4,
    z: 4,
    kind: 'pane',
    layer: glassLayer,
    facing: 0,
    half: 'bottom',
    connMask: 0,
  });
  assert.throws(
    () => emitWorldGlass(badVol, createTerrainMeshBuffers(), createTerrainMeshBuffers()),
    /Missing resolved window frameLayer/,
  );

  // Surface registry traits classify renamed emissive glazing without literal surface names.
  const glowLayer = cusTable.index(renameId('window_glow'));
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
