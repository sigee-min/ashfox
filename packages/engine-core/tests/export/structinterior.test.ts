import assert from 'node:assert/strict';
import {
  StructureInputError,
  buildStructureGlbBytes,
  compileStructureUnits,
  parseStructureSource,
} from '../../src';
import type { GltfDocument } from '../../src/export/targets/gltf/contract';
import { readCell } from '../../src/compiler/structure/bricks';
import { structureArchetype } from '../../src/export/targets/gltf/world/regional';
import { assertValidGlb, parseGlbJson } from '../support/glb';
import { meshVertCount, testShowcaseInteriorsInGlb } from '../support/interiorglb';
import { compileDirectoryWorkspace } from '../support/camera';
import { testStructureCatalog } from '../support/look';
import { registerTest } from '../support/pending';
import { compileTestModels } from '../support/propmodel';
import {
  loadShowcaseWorkspaceCached,
  loadStdLibsCached,
  showcaseEntryNames,
} from '../support/showcasecache';

const testOrthogonalShellAndLosslessInteriorSplit = async (): Promise<void> => {
  const models = compileTestModels(['village_wall', 'wall_lantern']);
  const uniqueModel = models.get('village_wall');
  const repeatModel = models.get('wall_lantern');
  assert.ok(uniqueModel?.kind === 'model' && repeatModel?.kind === 'model');

  const src = `ashfox 1
structure cozy_hall {
  size = (9b, 6b, 9b);
  palette {
    wall = stone_bricks; floor = oak_planks;
    door = iron_door(facing = south, half = lower, hinge = left, open = false);
    bed = red_bed(facing = north, part = foot); torch = torch;
  }
  box { from = (0b, 0b, 0b); to = (8b, 0b, 8b); block = floor; }
  box { from = (0b, 1b, 0b); to = (8b, 4b, 0b); block = wall; }
  box { from = (0b, 1b, 8b); to = (8b, 4b, 8b); block = wall; }
  box { from = (0b, 1b, 1b); to = (0b, 4b, 7b); block = wall; }
  box { from = (8b, 1b, 1b); to = (8b, 4b, 7b); block = wall; }
  box { from = (0b, 5b, 0b); to = (8b, 5b, 8b); block = wall; }
  set { at = (4b, 1b, 8b); block = door; }
  set { at = (2b, 1b, 2b); block = bed; }
  set { at = (4b, 2b, 1b); block = torch; }
}`;
  const hall = (source: string) =>
    compileStructureUnits(
      testStructureCatalog,
      'cozy_hall.ashfox',
      new Map([['cozy_hall.ashfox', parseStructureSource(source, 'cozy_hall.ashfox')]]),
      {},
      (_o, spec) => spec,
    );
  const base = hall(src);
  for (const [block, height] of [
    ['lantern(hanging = false)', 2.25],
    ['lantern(hanging = true)', 2.375],
    ['soul_lantern(hanging = false)', 2.25],
    ['soul_lantern(hanging = true)', 2.375],
    ['furnace(facing = north, lit = true)', 2.5],
    ['blast_furnace(facing = east, lit = true)', 2.5],
  ] as const) {
    const room = hall(src.replace('= torch;', '= ' + block + ';'));
    assert.deepEqual(room.playableMeta.lights[0]?.position, [0, height, -3], block);
  }
  for (const facing of FACING_CHOICES) {
    for (const part of ['head', 'foot']) {
      const room = hall(src.replace('north, part = foot', facing + ', part = ' + part));
      const axis = facing === 'north' || facing === 'south' ? 2 : 0;
      const low = (facing === 'north' || facing === 'west') === (part === 'head');
      const feet = new Set<number>();
      for (const { role, positions } of room.bakedMesh.batches) {
        if (role !== 'interior') continue;
        for (let i = 0; i < positions.length; i += 3) {
          if (positions[i + 1] === 1 && positions[i]! < -1 && positions[i + 2]! < -1)
            feet.add(positions[i + axis]!);
        }
      }
      assert.deepEqual(
        [...feet].sort((a, b) => a - b),
        low ? [-2.5, -2.375] : [-1.625, -1.5],
        facing + ' ' + part,
      );
    }
  }
  const withProps: typeof base = {
    ...base,
    customModels: { main_chest: uniqueModel.model, lamp: repeatModel.model },
    bakedMesh: {
      ...base.bakedMesh,
      instances: [
        { assetKey: 'main_chest', translation: [0, 1, 0], rotation: 0 },
        { assetKey: 'lamp', translation: [-2, 2, -2], rotation: 0 },
        { assetKey: 'lamp', translation: [2, 2, -2], rotation: 180 },
      ],
    },
  };
  const glbBase = buildStructureGlbBytes(base);
  const glbProps = buildStructureGlbBytes(withProps);
  const docBase = parseGlbJson(glbBase);
  const docProps = parseGlbJson(glbProps);
  assert.equal(
    meshVertCount(docProps, docProps.nodes.find((n) => n.name === 'cozy_hall_mesh')!.mesh),
    meshVertCount(docBase, docBase.nodes.find((n) => n.name === 'cozy_hall_mesh')!.mesh),
  );
  const intGroup = docProps.nodes.find((n) => n.name === 'cozy_hall_interior_props')!;
  assert.equal(intGroup.extras?.ashfoxRole, 'interior_props');
  assert.equal(intGroup.extras?.castShadowInWorld, false);
  const intChildren = (intGroup.children ?? []).map((idx) => docProps.nodes[idx]!);
  assert.ok(intChildren.some((c) => c.extensions?.EXT_mesh_gpu_instancing !== undefined));
  await assertValidGlb(glbProps, 'cozy_hall', { allowWarnings: false });
};

const DRAPERY_CHOICES = ['windows', 'doors', 'ceiling_span', 'wall', 'shelf'] as const;
const FACING_CHOICES = ['north', 'south', 'east', 'west'] as const;

const ATELIER = `ashfox 1 module atelier {
  export schema Landing : anchor {
    field side? : enum(north,south,east,west);
    capability entry { transform = at; target = socket; wall = side; }
  }
  export schema Perch : anchor {
    field rest : profile(lean = { offset = (0b,0.25b,0b); rotation = (12deg,0deg,0deg); });
    capability seat { transform = at; target = placement; pose = rest; }
  }
  export schema Hatch : anchor {
    field leaf : string; field angle : deg;
    capability hinge { pivot = at; target = leaf; swing = angle; }
  }
  export design stacked : arrangement { anchor = { query = { all = [rack]; }; };
    items = [{query = { all = [rack]; }; at = above; facing = outward;}]; }
  export design lattice : interior_profile { layer = floor_pattern; parts = [{u = (1, 15); y = (0, 1); v = (1, 15); tile = primary;}]; }
  export design sliding_shoji : interior_profile { layer = partition; parts = [{u_at = (0, 1); y_at = (0, 1); v = (0, 2); tile = timber;}, {role = door; u_at = (0, 1); y_at = (0, 0.5); v = (2, 4); tile = primary;}, {role = door; u_at = (0, 1); y_at = (0.5, 1); v = (2, 4); tile = metal;}]; }
  export design ledge : interior_profile { layer = wainscot; parts = [{u = (0, 16); y = (0, 2); v = (0, 6); tile = primary;}]; }
  export design noren : interior_profile { layer = drapery; form = slits; }
  export design tapestry : interior_profile { layer = drapery; form = panel; }
  export design trailing_vine : interior_profile { layer = drapery; form = strands; surface = foliage; }
  ${/export design NordicInterior[^]*?\n {2}\}/
    .exec(loadStdLibsCached().get('std/structure/style/interiors')!)![0]
    .replace('NordicInterior', 'Atelier')
    .replace('architecture = nordic;', 'architecture = atelier; block_palette = nordic;')
    .replace('floor_pattern = plank;', 'floor_pattern = lattice;')}
}`;

const entries = [{ name: 'target_room', path: 'target_room.ashfox' }];
const userWorkspace = (names: string[]) => {
  const modules = names.map((name) => ({ subpath: './' + name, path: name + '.ashfox' }));
  const manifest = { format: 'ashfox-package', version: 1, dependencies: [], entries, modules };
  return JSON.stringify({
    ...JSON.parse(loadShowcaseWorkspaceCached().cfg),
    packs: [],
    exports: [],
    packages: [{ name: 'rooms', root: 'assets/structures', manifest }],
  });
};

const RACK = 'std/asset/furniture/barrel_rack';
const stoveStd = new Map(loadStdLibsCached()).set(
  RACK,
  loadStdLibsCached().get(RACK)!.replace('contact = wood; }', 'contact = wood; exhaust = true; }'),
);

const compileFiles = (source: string, studio?: string, atelier = ATELIER) => {
  const files = [
    { path: 'assets/structures/target_room.ashfox', source },
    { path: 'assets/structures/atelier.ashfox', source: atelier },
  ];
  if (studio) files.push({ path: 'assets/structures/studio.ashfox', source: studio });
  const names = studio ? ['atelier', 'studio'] : ['atelier'];
  return compileDirectoryWorkspace(userWorkspace(names), files, stoveStd);
};

const compileUser = (source: string, studio?: string, atelier = ATELIER) => {
  const result = compileFiles(source, studio, atelier);
  assert.ok(result.ok, JSON.stringify(result.ok ? [] : result.diagnostics));
  const product = result.products.find((p) => p.kind === 'structure');
  assert.ok(product?.kind === 'structure');
  return product.structure;
};

const interiorSource = (item: string, ops = ''): string => `ashfox 1
structure target_room {
  import "./atelier.ashfox" as atelier;
  ${item.includes('stove') ? `import "${RACK}" as stove;` : ''}
  style = atelier.Atelier;
  size = (9b, 12b, 9b);
  palette {
    wall = stone_bricks;
    floor = oak_planks;
    glass = glass_pane;
    door = oak_door(facing = south, half = lower, hinge = left, open = false);
  }
  floor ground {
    at = 0b; height = 5b;
    room hall {
      from = (1b, 1b); size = (7b, 7b); kind = living;
      wall = wall; floor = floor; ceiling = wall;
      interior {
        dna { arch = rustic; }
        ${item}
      }
    }
    facade hall.east { window { at = center; size = (2b, 2b); y_offset = 1b; glass = glass; } }
    facade hall.south { door { at = center; size = (1b, 2b); block = door; } }
  }
  ${ops}
}`;

const compileInterior = (src: string) =>
  compileStructureUnits(
    testStructureCatalog,
    'target_room.ashfox',
    new Map([['target_room.ashfox', parseStructureSource(src, 'target_room.ashfox')]]),
    {},
    (_o, spec) => spec,
  );

const assertRejectedTarget = (
  item: string,
  offending: string,
  choices: readonly string[],
): void => {
  const src = interiorSource(item);
  for (const run of [
    () => parseStructureSource(src, 'target_room.ashfox'),
    () => compileInterior(src),
  ]) {
    assert.throws(run, (err: unknown) => {
      assert.ok(err instanceof StructureInputError, `expected StructureInputError for ${item}`);
      const issue = err.diagnostics[0];
      assert.ok(issue?.location?.span, `expected source span for ${item}`);
      const { start, end } = issue.location.span;
      assert.equal(src.slice(start.offset, end.offset), offending);
      assert.ok(
        err.message.includes(offending),
        `message should name ${offending}: ${err.message}`,
      );
      for (const choice of choices) {
        assert.ok(err.message.includes(choice), `message should list ${choice}: ${err.message}`);
      }
      return true;
    });
  }
};

const testInteriorTargetValidation = (): void => {
  const rise = 'box { from = (4b,1b,0b); to = (7b,1b,2b); block = wood; }';
  for (const [op, pass] of [
    ['', true],
    [rise + ' box { from = (4b,1b,0b); to = (4b,1b,2b); block = step; }', true],
    [rise, false],
    ['carve { from = (0b,0b,1b); to = (0b,0b,1b); }', false],
    ['carve { from = (4b,0b,0b); to = (4b,0b,2b); }', false],
    [
      'box { from = (0b,1b,0b); to = (7b,2b,0b); block = wood; } box { from = (0b,2b,1b); to = (7b,2b,2b); block = wood; }',
      false,
    ],
  ] as const) {
    const { audit, playableMeta } =
      compileInterior(`ashfox 1 structure target_room { size = (8b,5b,3b); enclosure = open;
    palette { wood = oak_planks; ${op.includes('step') ? 'step = oak_stairs(facing = east);' : ''} }
    box { from = (0b,0b,0b); to = (7b,0b,2b); block = wood; }
    anchor entry : std.entry { at = (0b,1b,1b); normal = west; } ${op} }`);
    assert.equal(audit.passed, pass, op);
    assert.equal(audit.metrics.walkableCells, playableMeta.navigation.walkableCellCount);
    if (pass) assert.equal(audit.metrics.walkableReachRatio, 1);
  }
  for (const mode of ['clear', 'blocked', 'rotated', 'arch', 'scifi', 'turned', 'split']) {
    const split = mode === 'split';
    const scifi = split || mode === 'scifi' || mode === 'turned';
    const opening =
      mode === 'arch'
        ? 'arch { at = center; size = (3b, 2b); }'
        : `window { at = center; size = (${split ? 7 : 3}b, 2b); y_offset = 1b; glass = glass; }`;
    const floor = `floor ground { at = 0b; height = 5b;
      room court { from = (1b, 7b); size = (${split ? 13 : 7}b, 5b); kind = courtyard; floor = floor; }
      room hall { from = (1b, 1b); size = (7b, 7b); kind = hall; wall = wall; floor = floor;
        ceiling = floor; interior { dna { arch = ${scifi ? 'scifi' : 'rustic'}; } } }
      ${
        split
          ? `room loft { from = (7b,1b); size = (7b,7b); kind = hall; wall = wall; floor = floor;
        ceiling = floor; interior { dna { arch = rustic; } } }`
          : ''
      }
      facade hall.south { ${opening} } }`;
    const body =
      mode === 'rotated' || mode === 'turned'
        ? `prefab unit { ${floor} } place unit { at = (13b, 0b, 2b); rotate = 90; }`
        : floor +
          (mode === 'blocked'
            ? 'box { from = (2b, 1b, 8b); to = (2b, 2b, 8b); block = wall; }'
            : '');
    const src = `ashfox 1 structure target_room { size = (18b, 8b, 18b);
      palette { wall = stone_bricks; floor = oak_planks; ${mode === 'arch' ? '' : 'glass = glass_pane;'} } ${body} }`;
    if (mode === 'clear' || mode === 'scifi' || split) {
      const doors = split
        ? 'door { at = 2b; size = (1b, 2b); } door { at = 8b; size = (1b, 2b); hinge = right; }'
        : 'door { at = center; size = (1b, 2b); hinge = right; }';
      const entry = src.replace(opening, doors).replace('glass = glass_pane;', '');
      for (const side of split ? ['court.north'] : ['hall.south', 'court.north']) {
        const { panels } = compileInterior(entry.replace('hall.south', side)).grid;
        for (const y of [1, 2])
          assert.deepEqual(
            panels!
              .filter(({ cell }) => cell[1] === y)
              .map(({ cell, motion, travel }) => [cell[0], motion, travel]),
            split
              ? [
                  [4, 'slide_x', 16],
                  [10, 'hinge_y', -90],
                ]
              : [[4, scifi ? 'slide_x' : 'hinge_y', scifi ? -16 : -90]],
            mode + ' ' + side,
          );
      }
    }
    const court = compileInterior(src.replace('hall.south', 'court.north'));
    if (split || mode === 'scifi') {
      // Sample the outward jamb at its foot and the deeper header above it.
      const trim = new Set<string>();
      for (const { positions, normals, textureId, uvs } of court.bakedMesh.batches) {
        const tiles = court.bakedMesh.textures[textureId]!.surfaceTiles;
        for (let i = 0; i < positions.length; i += 3) {
          const x = positions[i],
            y = positions[i + 1],
            z = positions[i + 2];
          if (x !== (split ? -5.25 : -6.25) && !(split && x === 2.25)) continue;
          if (normals[i + 2] !== 1 || !((y === 2 && z === -0.875) || (y === 4 && z > -0.86)))
            continue;
          const u = uvs[(i / 3) * 2],
            v = uvs[(i / 3) * 2 + 1];
          const tile = tiles?.find(
            ({ rect: [a, b, w, h] }) => u >= a && u <= a + w && v >= b && v <= b + h,
          );
          assert.equal(tile?.surface, x < 0 ? 'Block_scifi_rib' : 'ArchTimberTrimSurface');
          trim.add(x + ',' + y);
        }
      }
      assert.equal(trim.size, split ? 4 : 2);
      if (split) continue;
    }
    const hall = compileInterior(src);
    assert.deepEqual(court.lighting, hall.lighting);
    assert.deepEqual(
      court.grid.interiors![0]!.nbt_lowering.clearance,
      hall.grid.interiors![0]!.nbt_lowering.clearance,
    );
    assert.equal(court.audit.metrics.openingRatio, hall.audit.metrics.openingRatio);
    // The stud and jamb project south from z = -1 and sample the sunlit court.
    if (mode === 'clear' || mode === 'blocked') {
      const depths = new Set<number>();
      for (const { positions, normals, colors } of court.bakedMesh.batches) {
        for (let i = 0; i < positions.length; i += 3) {
          const x = positions[i],
            z = positions[i + 2];
          if (x <= -7 || x >= -6 || positions[i + 1] !== 2 || z <= -1 || normals[i + 2] !== 1)
            continue;
          assert.equal(colors[i], 1);
          depths.add(Number(((z + 1) * 16).toFixed(2)));
        }
      }
      assert.deepEqual([...depths].sort(), mode === 'clear' ? [1.55, 2] : []);
    }
    assert.deepEqual(court.bakedMesh.batches, hall.bakedMesh.batches, mode);
  }
  const capped = interiorSource(
    '',
    'box { from = (1b,4b,1b); to = (7b,4b,7b); block = wall; }',
  ).replace('ceiling = wall;', '');
  for (const [op, indoor] of [
    ['', true],
    ['set { at = (4b,4b,4b); block = smithing_table; }', true],
    ['carve { from = (4b,1b,1b); to = (4b,2b,1b); }', false],
  ] as const) {
    const { playableMeta, grid, audit, bakedMesh } = compileUser(capped.replace(/}$/, op + '}'));
    assert.equal(playableMeta.zones[0]!.enclosed, indoor);
    assert.equal(grid.roomRecords?.length, Number(indoor));
    assert.equal(
      audit.hardGates.find((g) => g.id === 'exterior_envelope_integrity')?.passed,
      indoor,
    );
    if (indoor) assert.equal(grid.roomRecords![0]!.openings.length, 2);
    const lights = bakedMesh.batches.find(
      (b) => b.role === 'interior' && b.layer === 'emissive',
    )!.positions;
    let besideDoor = false;
    for (let i = 0; i < lights.length; i += 3) {
      const [x, y, z] = lights.slice(i, i + 3);
      assert.ok(!(x > 2.3 && y >= 2 && y < 4 && z > -1.5 && z < 0.5));
      if (z > 2.3 && Math.abs(x) > 0.5) besideDoor = true;
    }
    assert.ok(besideDoor);
  }
  const leak = interiorSource('', 'carve { from = (4b,5b,4b); to = (4b,5b,4b); }');
  for (const mode of ['open', 'enclosed']) {
    const { audit, playableMeta } = compileUser(
      leak.replace('size =', `enclosure = ${mode}; size =`),
    );
    assert.equal(playableMeta.zones[0]!.enclosed, false);
    assert.ok(audit.hardGates.some((g) => g.id === 'weatherproof_enclosure' && !g.passed));
  }
  assert.deepEqual(
    compileUser(leak).audit,
    compileUser(leak.replace('size =', 'enclosure = enclosed; size =')).audit,
  );
  assert.throws(
    () =>
      compileInterior(
        'ashfox 1 structure oak { traits { tags = [tree]; } enclosure = open; size = (3b,3b,3b); set { at = (0b,0b,0b); block = oak_log; } }',
      ),
    /enclosure/,
  );
  // The front flap swings past its cell halfway through, then returns inside it.
  const bench = `ashfox 1 model bench {
  import "std/core/palette/ramps" as ramps;
   import "./atelier.ashfox" as rules;
   anchor perch : rules.Perch { at = (0u,13u,0u); facing = north; rest = lean; }
   anchor pull : rules.Hatch { at = (0u,12u,7u); leaf = "lid"; angle = 90deg; }
   resource Rig : rig_contract {
    joint root { parent = none; role = root; channels = rotation; }
    joint lid { parent = root; leaf = hinge_x; role = prop; channels = rotation; }
   }
   skeleton Fixed : Rig { bind root { parent_origin = (0,0,0); } bind lid { parent_origin = (0,12u,7u); } }
   states { initial = shut; state shut = 0 { lid.rotation = (0deg,0deg,0deg); }
    state open = 1 { lid.rotation = (90deg,0deg,0deg); } }
   resource Wood : surface_contract { chart board { layout = box; } chart top { layout = box; } material = opaque; }
   surface oak : Wood { material = opaque; texture tile { background = wood; background_alpha = 255;
    palette { wood = ramp(#a96532, ramps.warm); } chart board { layout = box; fill = wood; } chart top { layout = box; fill = wood; } } }
   component Box {
    requires rig rigging : Rig; requires surface skin : Wood;
    bind bone root to rigging.root; bind bone lid to rigging.lid;
    geometry {
     bone root { cube back { at = (-7u,0u,7u); size = (14u,12u,1u); surface = skin.board; } }
     bone lid { cube panel { at = (-7u,12u,-7u); size = (14u,1u,14u); surface = skin.top; } cube flap { at = (-7u,0u,-7u); size = (14u,12u,1u); surface = skin.board; } }
    }
   }
   settings { density = 16; forward = north; profile = prop; }
   skeleton = Fixed; use body : Box { rigging = Rig; skin = oak; }
  }`;
  const opening = (pose: string, extra = '', ops = '') =>
    interiorSource(
      `architecture { baseboard = none; wainscot = none; floor_pattern = none; } place bench { asset = box; ${pose} } ${extra}`,
      ops,
    ).replace('as atelier;', 'as atelier; import "./studio.ashfox" as box;');
  const flush = 'at = (4,1,2); facing = south; against = wall;';
  const rotated = 'at = (6,1,4); facing = west; against = wall;';
  for (const [source, obstacle] of [
    [opening(flush), ''],
    [opening(rotated), 'sill'],
    [opening(rotated).replace('y_offset = 1b', 'y_offset = 2b'), ''],
    [opening(flush, '', 'set { at = (4b,1b,3b); block = wall; }'), 'grid'],
    [opening(flush, 'place neighbor { asset = box; at = (4,1,3); facing = south; }'), 'neighbor'],
  ] as const) {
    const result = compileFiles(source, bench);
    assert.equal(result.ok, !obstacle, JSON.stringify(result.ok ? obstacle : result.diagnostics));
    if (!result.ok)
      assert.match(
        JSON.stringify(result.diagnostics),
        new RegExp('bench.*' + obstacle + '|' + obstacle + '.*bench'),
      );
  }
  for (const bad of [
    bench.replace('"lid"', '"absent"'),
    bench.replace('angle = 90deg', 'angle = 80deg'),
    bench.replace(
      'resource Rig',
      'anchor other : rules.Hatch { at = (0u,12u,7u); leaf = "lid"; angle = 90deg; } resource Rig',
    ),
  ]) {
    const result = compileFiles(opening(flush), bad);
    assert.ok(
      !result.ok && result.diagnostics.some((d) => d.code === 'hooks.invalid-part-binding'),
    );
  }
  const pair = compileUser(
    opening(
      flush,
      'place twin { asset = box; at = (2,1,4); facing = east; }',
      'anchor gate : atelier.Landing { room = hall; side = south; }',
    ).replace('style = atelier.Atelier;', ''),
    bench,
  );
  const gate = pair.hooks!.anchors.find((a) => a.id === 'gate')!;
  assert.deepEqual(gate.capability, { kind: 'entry', target: 'gate' });
  assert.deepEqual(pair.playableMeta.sockets[0]?.position, gate.position);
  assert.ok(
    gate.aperture &&
      pair.playableMeta.interactables.some(
        ({ panel }) =>
          panel?.capability?.kind === 'hinge' &&
          panel.aperture === gate.aperture &&
          panel.placement === gate.placement,
      ),
  );
  const seats = pair.hooks!.anchors.filter((a) => a.capability?.kind === 'seat');
  assert.equal(new Set(seats.map((a) => a.placement)).size, 2);
  for (const seat of seats)
    assert.deepEqual(seat.capability, {
      kind: 'seat',
      target: 'perch',
      profile: { id: 'lean', offsetBlocks: [0, 0.25, 0], rotationDegrees: [12, 0, 0] },
    });
  assert.equal(
    compileFiles(opening(flush), bench.replace('rest = lean', 'rest = missing')).ok,
    false,
  );
  const hatches = pair.hooks!.anchors.filter((a) => a.schema === 'atelier.Hatch');
  assert.equal(new Set(hatches.map((a) => a.placement)).size, 4);
  assert.equal(hatches.filter((a) => a.aperture).length, 2);
  const lids = hatches.filter((a) => a.capability?.target === 'lid');
  assert.equal(lids.length, 2);
  const ids = parseGlbJson<GltfDocument>(buildStructureGlbBytes(pair)).nodes.map(
    (n) => n.extras?.ashfoxId,
  );
  for (const a of lids) assert.ok(ids.includes(a.placement + ':lid'));
  for (const [facing, axis, sign] of [
    ['north', 0, -1],
    ['south', 0, 1],
    ['east', 2, -1],
    ['west', 2, 1],
  ] as const) {
    const src = interiorSource(
      `place desk { asset = desk; group = groups.StudyNook; at = (3,1,3); facing = ${facing}; }`,
    ).replace(
      'as atelier;',
      `as atelier;
      import "std/structure/arrangement/groups" as groups;
      import "std/asset/furniture/writing_desk" as desk;
      import "std/asset/furniture/oak_chair" as chair;
      import "std/asset/furniture/desk_lamp" as lamp;`,
    );
    const mounts = compileUser(src).grid.interiors![0]!.custom_mounts;
    assert.equal(mounts.find((m) => m.id === 'desk:0:0')!.at_16[axis], 64 + sign * 8, facing);
  }
  const auto = opening(rotated.replace('facing = west;', ''));
  const place = () => compileUser(auto, bench).grid.interiors![0]!.custom_mounts[0]!;
  const first = place();
  assert.deepEqual(first, place());
  assert.notDeepEqual(first.at_16, [93, 16, 72]);

  const invalidCases: readonly (readonly [string, string, readonly string[]])[] = [
    ['drapery curtains { on = window; }', 'window', DRAPERY_CHOICES],
    ['drapery atelier.noren { on = door; }', 'door', DRAPERY_CHOICES],
    ['drapery banner { on = bogus; }', 'bogus', DRAPERY_CHOICES],
    ['drapery curtains { on = 99; }', '99', DRAPERY_CHOICES],
    [
      'partition screen { style = atelier.sliding_shoji; on = diagonal; at = 5; }',
      'diagonal',
      FACING_CHOICES,
    ],
    ['partition screen { style = atelier.sliding_shoji; on = 99; at = 5; }', '99', FACING_CHOICES],
    [
      'partition screen { style = atelier.sliding_shoji; on = diagonal; axis = x; at = 5; }',
      'diagonal',
      FACING_CHOICES,
    ],
    ['partition screen { style = atelier.sliding_shoji; axis = y; at = 5; }', 'y', ['x', 'z']],
    [
      'partition screen { style = atelier.sliding_shoji; on = east; axis = x; at = 5; }',
      'x',
      ['east', 'z'],
    ],
  ];
  for (const [item, offending, choices] of invalidCases) {
    assertRejectedTarget(item, offending, choices);
  }

  const draperyCases: readonly (readonly [string, string, 'window' | 'door' | 'span'])[] = [
    ['drapery curtains { on = windows; }', 'windows', 'window'],
    ['drapery curtains { }', 'windows', 'window'],
    ['drapery atelier.noren { on = doors; }', 'doors', 'door'],
    ['drapery banner { on = ceiling_span; }', 'ceiling_span', 'span'],
    ['drapery atelier.tapestry { on = wall; }', 'wall', 'span'],
    ['drapery atelier.trailing_vine { on = shelf; }', 'shelf', 'span'],
    [
      'drapery curtains { on = windows; from = (32, 64, 32); to = (64, 48, 32); }',
      'windows',
      'span',
    ],
  ];
  for (const [item, expectedTarget, mode] of draperyCases) {
    const product = compileUser(interiorSource(item));
    const room = product.grid.interiors?.[0];
    assert.ok(room, `expected compiled interior for ${item}`);
    const draped = room.input.draperies?.[0];
    assert.ok(draped, `expected lowered drapery for ${item}`);
    assert.equal(draped.on_target, expectedTarget);
    if (mode === 'window') assert.equal(draped.facing, 'east');
    else if (mode === 'door') assert.equal(draped.facing, 'south');
    assert.ok(
      room.ir.boxes.some((b) => b.semantic_tag?.startsWith('drapery:')),
      `expected emitted drapery boxes for ${item}`,
    );
  }

  for (const [options, axis, offset, travel] of [
    ['open_ratio = 0;', 'x', 0, 32],
    ['on = east; open_ratio = 0;', 'z', 0, 32],
    ['on = north; open_ratio = 0.5;', 'x', 16, 32],
    ['axis = x; open_ratio = 1;', 'x', 32, 32],
    ['axis = z; open_ratio = 1;', 'z', 32, 32],
    ['on = east; axis = z; open_ratio = 0.5;', 'z', 16, 32],
    ['doorway_at = 6; open_ratio = 0.5;', 'x', 8, 16],
    ['', 'x', 13, 32],
    ['open_ratio = 0.015625;', 'x', 1, 32],
  ] as const) {
    const item = `partition screen { style = atelier.sliding_shoji; at = 5; ${options} }`;
    const product = compileUser(interiorSource(item));
    const leaves = product.grid.interiors![0]!.ir.boxes.filter((b) => b.panel);
    assert.equal(leaves.length, 2 * (travel / 16));
    const { panels } = structureArchetype(product, {});
    const i = axis === 'x' ? 0 : 2;
    for (let index = 0; index < leaves.length; index += 2) {
      const { cell } = leaves[index]!.panel!;
      const boxes = leaves.filter((b) => b.panel!.cell[i] === cell[i]);
      for (const box of boxes) assert.equal(box.from_16[i] - cell[i] * 16, offset, item);
      assert.deepEqual(
        boxes.flatMap((b) => [b.from_16[1], b.to_16[1]]),
        [16, 48, 48, 80],
      );
      const tiles = boxes.map((b) => b.tile_id);
      assert.deepEqual(tiles, ['oak_planks', 'iron_flue']);
      const anchors = product.hooks!.anchors.filter(
        (a) => a.placement === 'cell:' + cell.join(':'),
      );
      assert.equal(anchors.length, 1);
      const anchor = anchors[0]!;
      assert.deepEqual(anchor.capability, {
        kind: 'slide',
        target: 'panel',
        travelBlocks: travel / 16,
      });
      const placements = panels.cells.filter((c) =>
        c.position.every((v, k) => v === anchor.position[k]),
      );
      assert.equal(placements.length, 1);
      const { source, state, rotation } = placements[0]!;
      assert.equal(rotation, i === 0 ? 0 : 270);
      assert.equal(state, offset === 0 ? 0 : offset === travel ? 1 : 2);
      const { bytes, colliders } = panels.definitions.get(source)!();
      const doc = parseGlbJson<GltfDocument>(bytes);
      const parts = doc.meshes![0]!.primitives;
      assert.deepEqual(
        parts.map((p) => doc.materials![p.material!]!.name),
        tiles,
      );
      const spans = parts.map((p) => doc.accessors![p.attributes.POSITION]!);
      assert.deepEqual(
        spans.flatMap((a) => [a.min![1], a.max![1]]),
        [-32767, 0, 0, 32767],
      );
      const solids = colliders.colliders;
      assert.ok(solids.every((b) => b.shape === 'box' && b.bone === 'panel'));
      assert.deepEqual(
        solids.flatMap((b) => (b.shape === 'box' ? [b.min[1], b.max[1]] : [])),
        [0, 2, 2, 4],
      );
      assert.deepEqual([colliders.aabb.min[1], colliders.aabb.max[1]], [0, 4]);
      if (travel === 16) {
        const variant = ATELIER.replace('tile = metal;', 'tile = timber;');
        const changed = compileUser(interiorSource(item), undefined, variant);
        assert.ok(!structureArchetype(changed, {}).panels.definitions.has(source));
      }
      const { poses, transitions } = doc.extras!.ashfox!.states!;
      assert.equal(poses.find((p) => p.code === state)!.values[0], offset);
      assert.equal(poses[1]!.values[0], travel);
      assert.equal(
        transitions.find((t) => t.from === state && t.to === 0)?.duration ?? 0,
        (0.25 * offset) / travel,
      );
    }
  }
  const named = interiorSource('architecture { floor_pattern = atelier.lattice; }');
  const own = compileUser(named.replace('style = atelier.Atelier;', ''));
  assert.ok(own.grid.interiors![0]!.ir.boxes.some((b) => b.semantic_tag === 'floor_lattice'));
  const studio = ATELIER.replace('atelier {', 'studio { import "./atelier.ashfox" as inner;')
    .replace(/export schema Hatch[^]*?\n  }/, '')
    .replace('architecture = atelier', 'architecture = studio')
    .replace('floor_pattern = lattice', 'floor_pattern = inner.lattice')
    .replace('u = (1, 15)', 'u = (1, 9)')
    .replace('tile = primary', 'tile = metal');
  const imports = ['import "./atelier.ashfox" as atelier;', 'import "./studio.ashfox" as studio;'];
  for (const order of [imports.join(' '), imports.reverse().join(' ')]) {
    const pattern = 'architecture { floor_pattern = studio.lattice; }';
    const loft = UPPER.split('staircase')[0]!.replace(
      'arch = rustic; }',
      'arch = studio; } ' + pattern,
    );
    const src = interiorSource('', loft)
      .replace('arch = rustic;', 'arch = studio;')
      .replace('import "./atelier.ashfox" as atelier;', order);
    const floors = compileUser(src, studio).grid.interiors!.map(({ ir }) => {
      const box = ir.boxes.find((b) => b.semantic_tag === 'floor_lattice')!;
      return [box.to_16[0] - box.from_16[0], box.tile_id];
    });
    assert.deepEqual(floors, [
      [14, 'oak_planks'],
      [8, 'iron_flue'],
    ]);
  }
  const badProfile = compileFiles(
    named
      .replace('as atelier;', 'as atelier; import "./studio.ashfox" as studio;')
      .replace('atelier.lattice', 'studio.lattice'),
    studio.replace('layer = floor_pattern;', 'layer = floor_pattern; open = true;'),
  );
  assert.equal(badProfile.ok ? '' : badProfile.diagnostics[0]!.code, 'structure.invalid-profile');
  const spare = compileFiles(named.replace('as atelier;', `as atelier; import "${RACK}" as x;`));
  assert.equal(spare.ok ? '' : spare.diagnostics[0]!.code, 'structure.unused-import');
};

const UPPER = `floor upper { at = 5b; height = 4b; room loft { from = (1b, 1b); size = (7b, 7b);
    wall = wall; floor = floor; ceiling = floor; interior { dna { arch = rustic; } } } }
  staircase { in_room = hall; style = spiral; at = (4b, 4b); y_from = 0b; y_to = 5b;
    facing = south; width = 1b; stair = oak_stairs; landing = floor; headroom = 3b; }`;
const FLUE = `roof { on = hall; style = gable; axis = x; stair = wall; trim = wall; ridge = wall;
  gable = wall; chimney { room = hall; corner = nw; offset = (2b, 1b); width = 1b; rise = 2b;
  block = wall; cap = true; } }`;
const column = 'box { from = (0b, 0b, 0b); to = (0b, 8b, 0b); block = wall; }';
const arm = (block: string) => `box { from = (1b, 8b, 0b); to = (7b, 8b, 0b); block = ${block}; }`;
const FLOATING = 'set { at = (0b, 9b, 0b); block = wall; }';
const TIP = 'set { at = (7b, 8b, 0b); block = wall; }';
const INTRUSION = 'set { at = (2b, 2b, 4b); block = wall; }';
const BLOCKER = 'set { at = (5b, 4b, 5b); block = wall; }';
const STOVE = 'place stove { asset = stove; at = (3, 1, 2); }';

const CUT = 'carve { from = (4b, 4b, 3b); to = (4b, 4b, 3b); }';
const WIDE = `prefab vent { ${FLUE.replace('on = hall;', 'from = (1b, 5b, 1b); to = (7b, 5b, 7b);').replace('width = 1b', 'width = 2b').replace('(2b, 1b)', '(1b, 1b)')} }
  place vent { at = (8b, 0b, 0b); rotate = 90; }`;

/** Interior item, added operations, the fault they raise and the operation it blames. */
const LOADS: readonly (readonly [string, string, string?, string?])[] = [
  ['architecture { floor_pattern = lattice; }', '', 'structure.invalid-profile'],
  ['architecture { floor_pattern = atelier.Atelier; }', '', 'structure.invalid-profile'],
  ['architecture { wainscot = atelier.ledge; }', '', 'structure.invalid-profile'],
  ['architecture { wainscot = atelier.paneled; }', '', 'structure.invalid-profile'],
  ['architecture { wainscot = absent.paneled; }', '', 'structure.invalid-profile'],
  ['', `${column} ${arm('floor')}`],
  ['', `${column} ${arm('wall')}`, 'structure.unsupported', arm('wall')],
  ['', `${column} ${arm('floor')} ${TIP}`, 'structure.unsupported', TIP],
  ['', `${column} mirror { axis = z; at = 4; ${FLOATING} }`, 'structure.unsupported', FLOATING],
  ['', INTRUSION, 'structure.wall-intrusion', INTRUSION],
  ['', `${UPPER} ${BLOCKER}`, 'structure.stair-blocked', BLOCKER],
  ['place shelf { asset = stove; at = (4, 3, 4); }', '', 'structure.interior-prop-collision'],
  [
    STOVE.replace('asset = stove;', 'asset = stove; group = atelier.stacked;'),
    '',
    'structure.invalid-facing',
  ],
  [STOVE, FLUE],
  [STOVE, '', 'structure.blocked-exhaust'],
  [STOVE, CUT.replaceAll('4b, 4b, 3b', '4b, 5b, 2b')],
  [STOVE, WIDE],
  [STOVE, WIDE + CUT, 'structure.blocked-exhaust'],
  [STOVE, FLUE + CUT, 'structure.blocked-exhaust'],
  [
    STOVE,
    FLUE + CUT + 'box { from = (5b, 1b, 3b); to = (5b, 10b, 3b); block = wall; }',
    'structure.blocked-exhaust',
  ],
  [STOVE, FLUE + CUT.replaceAll('4b, 4b', '4b, 10b'), 'structure.blocked-exhaust'],
];

const GLAZED = `mirror { axis = z; at = 4; facade hall.north {
  window { at = 1; size = (1b, 2b); y_offset = 1b; glass = glass; } } }`;
const SIDE = `room side { from = (4b, 1b); size = (4b, 7b); kind = living; wall = wall;
  floor = floor; ceiling = wall; } facade hall.east`;

const testLoadsAndRecords = async (): Promise<void> => {
  const longArm = arm('floor').replace('7b', '10b');
  for (const [rules, beam, code] of [
    ['wood = 32; stone = 9;', longArm],
    ['stone = 9;', longArm, 'structure.unsupported'],
    ['wood = 32;', arm('wall'), 'structure.unsupported'],
    ['stone = 9; wood = 32;', arm('wall')],
    ['wood = 0;', arm('floor'), 'structure.unsupported'],
    ['wood = 33;', longArm, 'structure.syntax'],
    ['wood = -1;', longArm, 'structure.syntax'],
    ['default = 9;', longArm, 'structure.syntax'],
    ['wood = 8; wood = 32;', longArm, 'structure.syntax'],
    ['wood = 32; wood = 8;', longArm, 'structure.syntax'],
  ] as const) {
    const source = interiorSource('', `support { ${rules} } ${column} ${beam}`).replace(
      '9b, 12b',
      '11b, 12b',
    );
    const result = compileFiles(source);
    const issue = result.ok ? undefined : result.diagnostics[0];
    assert.equal(issue?.code, code, `${rules}: ${issue?.message}`);
    if (code === 'structure.syntax') {
      const { start, end } = issue!.location!.span!;
      assert.ok(rules.includes(source.slice(start.offset, end.offset)));
    }
  }
  for (const [item, ops, code, blamed] of LOADS) {
    const source = interiorSource(item, ops);
    const result = compileFiles(source);
    const issue = result.ok ? undefined : result.diagnostics[0]!;
    assert.equal(issue?.code, code, `${ops}: ${issue?.message}`);
    const span = issue?.location?.span;
    if (code === 'structure.blocked-exhaust')
      assert.ok(source.slice(span!.start.offset, span!.end.offset).includes(STOVE));
    if (blamed) assert.equal(source.slice(span!.start.offset, span!.end.offset), blamed);
    if (code) continue;
    const moved = `// moved\n\n${source}`;
    assert.deepEqual(
      buildStructureGlbBytes(compileUser(moved)),
      buildStructureGlbBytes(compileUser(source)),
    );
  }
  const low = FLUE.replace('on = hall;', 'from = (1b, 0b, 1b); to = (7b, 0b, 7b);').replace(
    'rise = 2b',
    'rise = 1b',
  );
  const upstairs = UPPER.split('staircase')[0]!.replace(
    'arch = rustic; }',
    `arch = rustic; } ${STOVE.replace('3, 1', '3, 6')}`,
  );
  const lower = compileFiles(interiorSource(STOVE, upstairs + low).replace(STOVE, ''));
  assert.equal(lower.ok ? '' : lower.diagnostics[0]!.code, 'structure.blocked-exhaust');
  const [hall, loft] = compileUser(interiorSource('', UPPER)).grid.roomRecords!;
  assert.deepEqual(
    [hall!.ceiling[0]!.owner, ...hall!.adjacent, ...loft!.adjacent],
    [loft!.id, loft!.id, hall!.id],
  );
  for (const [ops, area] of [
    [UPPER.split('staircase')[0]!, 0],
    [UPPER, 768],
    [UPPER + ' set { at = (5b, 5b, 5b); block = wall; }', 512],
  ] as const) {
    const cuts = compileUser(interiorSource('', ops))
      .grid.roomRecords!.flatMap((r) => r.openings)
      .filter((o) => o.kind === 'stair');
    assert.deepEqual(
      cuts.map((o) => o.clearArea),
      area ? [area] : [],
    );
    for (const cut of cuts) {
      assert.ok(cut.treads?.some((b) => b.join() === '48,92,64,64,96,68'));
      assert.ok(cut.recesses?.some((b) => b.join() === '48,92,68,64,96,80'));
      assert.deepEqual(
        [cut.outward, cut.beyond, cut.rect[1], cut.rect[4]],
        [[0, 1, 0], loft!.id, 80, 96],
      );
    }
  }
  assert.deepEqual(
    hall!.ceiling.filter((c) => c.owner === hall!.id).map((c) => c.box),
    [[48, 80, 80, 96, 96, 96]],
  );
  const [floor, run] = UPPER.split('staircase');
  const wide = floor!.replace('(7b, 7b)', '(13b, 13b)');
  const splitFloor = wide
    .replace('(13b, 13b)', '(7b, 13b)')
    .replace(
      /room loft .*?\n.*? } } }/,
      (left) => left + left.replace('loft', 'right').replace('(1b, 1b)', '(7b, 1b)'),
    );
  const straight = run!.replace('spiral', 'straight').replace('south', 'east');
  const turn = run!
    .replace('spiral', 'l_turn')
    .replace('south', 'north')
    .replace('(4b, 4b)', '(3b, 9b)');
  for (const [level, flight, areas] of [
    [splitFloor, 'staircase' + straight, [512, 256]],
    [wide, `mirror { axis = x; at = 7; staircase${turn} }`, [1024, 1024]],
  ] as const) {
    const src = interiorSource('', level + flight)
      .replace('(9b, 12b, 9b)', '(15b, 12b, 15b)')
      .replace('(7b, 7b)', '(13b, 13b)');
    const cuts = compileUser(src).grid.roomRecords![0]!.openings.filter((o) => o.kind === 'stair');
    assert.deepEqual(
      cuts.map((o) => o.clearArea),
      areas,
    );
    assert.deepEqual(
      cuts.map((o) => o.recesses!.length),
      level === wide ? [3, 3] : [0, 3],
    );
    if (level === wide)
      assert.deepEqual(
        cuts.map((o) => o.recesses![0]![0]),
        [96, 132],
      );
  }
  const glazed = compileUser(interiorSource('', GLAZED)).grid.roomRecords![0]!;
  for (const op of glazed.openings) {
    assert.equal(op.revealSplit, op.kind === 'door' ? 10.5 / 16 : 0.5, op.id);
  }
  const seen = glazed.openings.map((o) => `${o.outward}:${o.clearArea}`).sort();
  assert.deepEqual(seen, ['0,0,-1:512', '0,0,1:512', '0,0,1:512', '1,0,0:1024']);
  const split = interiorSource('').replace('size = (7b, 7b)', 'size = (4b, 7b)');
  const bare = interiorSource('').replace(/interior \{[\s\S]*?\}\s*\}/, '');
  const shared = split.replace('facade hall.east', SIDE);
  for (const [source, backing, indices] of [
    [bare, 'hall', 96],
    [bare.replace('window', 'bay_window').replace('(2b, 2b)', '(3b, 2b)'), 'hall', 324],
    [bare.replace('glass_pane', 'stone_bricks'), '', 0],
    [shared, '', 96],
    [shared.replace('hall.east', 'side.east'), 'side', 96],
  ] as const) {
    // The door has glass of its own.
    const room = source.replace(/door = oak_door.*;/, '').replace(/facade hall.south.*/, '');
    const asset = structureArchetype(compileUser(room), {});
    const doc = parseGlbJson(
      (
        await asset.fragments
          .find((f) => f.role === 'exterior')!
          .encode(
            asset.tiles.map((_, i) => i),
            false,
          )
      ).bytes,
    );
    const pane = doc.materials!.findIndex((m) => m.alphaMode === 'BLEND');
    const glass = doc.meshes.flatMap((m) => m.primitives).filter((p) => p.material === pane);
    assert.deepEqual(
      glass.map((p) => doc.accessors[p.indices!]!.count),
      indices ? [indices] : [],
    );
    if (indices) assert.deepEqual(doc.materials![pane]!.extras, { ashfoxPane: true });
    const backs = doc.materials!.flatMap((m) => m.extras?.ashfoxBackingRoom ?? []);
    assert.deepEqual(backs, backing ? [backing] : []);
    assert.equal(
      doc.nodes.some((n) => n.extras?.ashfoxRole === 'window_backing'),
      !!backing,
    );
    if (!source.includes('interior'))
      assert.equal(
        asset.fragments.some((f) => f.role === 'interior'),
        false,
      );
  }
  const [left, right] = compileUser(shared).grid.roomRecords!;
  assert.deepEqual(
    [left!.adjacent, right!.openings.map((o) => [o.outward, o.beyond])],
    [[right!.id], [[[-1, 0, 0], 'target_room/ground/hall']]],
  );
  const door = compileUser(
    split
      .replace('facade hall.east', SIDE)
      .replace('hall.east', 'hall.south')
      .replace('hall.south { door', 'hall.east { door'),
  ).grid;
  assert.deepEqual(door.openings.find((o) => o.kind === 'door')!.connectsRooms, ['hall', 'side']);
  assert.deepEqual(
    left!.walls.filter((w) => w.side === 'east').map((w) => w.box),
    [[64, 16, 16, 80, 80, 128]],
  );
  assert.deepEqual(glazed.ceiling, [{ box: [16, 80, 16, 128, 96, 128], owner: glazed.id }]);
  for (const upper of [false, true]) {
    const layout = (order: number[]) => {
      const peers = order
        .map(
          (n) =>
            `room side${n} { from = (${upper ? n : 4}b, ${upper ? 1 : n}b); size = (4b, ${upper ? 7 : 4}b); kind = living; wall = wall; floor = floor; ceiling = wall; }`,
        )
        .join(' ');
      const grid = compileUser(
        upper
          ? interiorSource('', `floor upper { at = 5b; height = 4b; ${peers} }`)
          : split.replace('facade hall.east', peers + ' facade hall.east'),
      ).grid;
      assert.ok(grid.openings.every((o) => !o.connectsRooms));
      return [...grid.roomRecords!].sort((a, b) => a.id.localeCompare(b.id));
    };
    const full = layout([1, 4]);
    assert.deepEqual(layout([4, 1]), full);
    for (const records of [full, layout([1])]) {
      const [base, first, second] = records;
      const edge = second ? 64 : 80;
      const spans = upper
        ? base!.ceiling.map((c) => [c.box, c.owner])
        : base!.walls.filter((w) => w.side === 'east').map((w) => [w.box, w.neighbor]);
      assert.deepEqual(spans, [
        [upper ? [16, 80, 16, edge, 96, 128] : [64, 16, 16, 80, 80, edge], first!.id],
        [
          upper ? [edge, 80, 16, 128, 96, 128] : [64, 16, edge, 80, 80, 128],
          second?.id ?? (upper ? base!.id : 'exterior'),
        ],
      ]);
      assert.deepEqual(base!.adjacent, upper ? [] : records.slice(1).map((r) => r.id));
      for (const peer of records.slice(1)) {
        const links = peer.openings.filter((o) => o.beyond === base!.id);
        assert.equal(links.length, upper ? 0 : 1);
        assert.deepEqual(
          links.map((o) => o.rect),
          base!.openings.filter((o) => o.beyond === peer.id).map((o) => o.rect),
        );
      }
    }
  }
};

const testPlacedAnchorsAndOpenTruss = async (): Promise<void> => {
  const rules = `ashfox 1 module atelier { export schema Spot : anchor {
    field level : int = 2; field active : bool = true; field item? : asset; }
    export schema Socket : anchor {} }`;
  const desk = 'anchor desk : local.Spot { at = (1b,1b,0b); facing = east; level = 7; item = s; }';
  const studio = `ashfox 1 module studio {
    import "std/structure/block/solids" as s;
    import "./atelier.ashfox" as local;
    palette { rock = s.block_stone; }
    export prefab Spare { anchor unused : local.Spot {} }
    export prefab Desk { set { at = (0b,0b,0b); block = rock; } ${desk} target desk { minecraft = "minecraft:stone"; } }
    export prefab Pair { place Desk { at = (1b,0b,0b); rotate = 90; } } }`;
  const hall = `ashfox 1 structure target_room {
    import "./studio.ashfox" as kit;
    import "./atelier.ashfox" as rules; size = (8b,6b,8b);
    anchor direct : rules.Spot { at = (2b,1b,2b); }
    ${[0, 90, 180, 270].map((turn) => `place kit.Pair { at = (4b,1b,4b); rotate = ${turn}; }`).join(' ')} }`;
  const hooks = compileUser(hall, studio, rules).hooks!;
  assert.deepEqual(
    hooks.anchors.map((a) => [a.id, a.position, a.normal]),
    [
      ['Pair_1.Desk_1.desk', [2, 2, 1], [0, 0, 1]],
      ['Pair_2.Desk_1.desk', [0, 2, 2], [-1, 0, 0]],
      ['Pair_3.Desk_1.desk', [-1, 2, 0], [0, 0, -1]],
      ['Pair_4.Desk_1.desk', [1, 2, -1], [1, 0, 0]],
      ['direct', [-2, 1, -2], [0, 0, 1]],
    ],
  );
  assert.ok(
    hooks.anchors
      .slice(0, 4)
      .every((a) => a.schema === 'atelier.Spot' && a.mcBlock === 'minecraft:stone'),
  );
  assert.deepEqual(hooks.anchors[0]!.props, { active: true, item: 's', level: 7 });
  assert.deepEqual(hooks.anchors.at(-1)!.props, { active: true, level: 2 });
  assert.deepEqual(compileUser(hall, studio, rules).hooks, hooks);
  for (const invalid of [
    desk.replace('local.Spot', 'local.Missing'),
    desk.replace('item = s', 'item = missing'),
    desk + desk,
  ]) {
    const result = compileFiles(hall, studio.replace(desk, invalid), rules);
    assert.ok(
      !result.ok &&
        result.diagnostics.some(
          (d) => d.file?.endsWith('studio.ashfox') && d.message.includes('Pair_1.Desk_1'),
        ),
    );
  }

  const seat = 'anchor desk : rules.Spot { at = (3.5b,1.5625b,2b); facing = east; }';
  const marks = `anchor mark : rules.Socket { at = (3.5b,1b,1.5b); }
    anchor door : std.entry { room = hall; at = (3b,1b,1b); normal = west; }`;
  const housed = (ops: string) => `ashfox 1 structure target_room {
    import "./atelier.ashfox" as rules; import "std/structure/block/solids" as s;
    size = (18b,9b,18b); enclosure = open; palette { rock = s.block_stone; mark = s.block_bricks; }
    anchor direct : rules.Spot { at = (2b,1b,2b); } ${ops} }`;
  const cabin = (header: string, body = seat) => `room ${header} {
    from = (1b,1b); size = (5b,4b); wall = rock; floor = rock; ${body} target desk { minecraft = "minecraft:stone"; } }`;
  const turned = (header: string, turn: number, body?: string) =>
    housed(`prefab A { box { from = (1b,0b,1b); to = (5b,2b,4b); block = rock; }
      floor ground { at = 2b; height = 4b; repeat { axis = x; count = 1; step = 1; ${cabin(header, body)} } }
      set { at = (4b,3b,2b); block = mark; } } place A { at = (9b,0b,9b); rotate = ${turn}; }`);
  for (const [header, turn, normal, [sx, sz]] of [
    ['hall', 0, [1, 0, 0], [0, 0.5]],
    ['hall', 90, [0, 0, 1], [-0.5, 0]],
    ['hall : std.courtyard', 180, [-1, 0, 0], [0, -0.5]],
    ['hall : std.courtyard', 270, [0, 0, -1], [0.5, 0]],
  ] as const) {
    const placed = compileUser(turned(header, turn, seat + marks), undefined, rules);
    const { states, voxels } = placed.grid;
    const mark = states.findIndex((s) => s.block === 'bricks');
    const cell = Array.from({ length: 18 * 9 * 18 }, (_, i) => i).find(
      (i) => readCell(voxels, i) === mark,
    )!;
    const [x, y, z] = [
      (cell % 18) - 8.5,
      Math.floor(cell / 324),
      (Math.floor(cell / 18) % 18) - 8.5,
    ];
    const regional = await structureArchetype(placed, {}).fragments[0]!.encode([0, 1, 2], false);
    for (const bytes of [buildStructureGlbBytes(placed), regional.bytes]) {
      const doc = parseGlbJson<GltfDocument>(bytes);
      for (const [id, at] of [
        ['A_1.repeat_1.desk', [x + sx, y + 0.5625, z + sz]],
        ['A_1.repeat_1.mark', [x, y, z]],
        ['door', [x, y, z]],
      ] as const) {
        for (const { anchors } of [placed.hooks!, doc.extras!.ashfox!.hooks!])
          assert.deepEqual(anchors.find((a) => a.id === id)!.position, at, `${turn} ${id}`);
        assert.deepEqual(doc.nodes.find((n) => n.name === 'anchor_' + id)!.translation, at);
      }
      const anchor = doc.extras!.ashfox!.hooks!.anchors.find((a) => a.id.endsWith('.desk'))!;
      assert.deepEqual([anchor.normal, anchor.room], [normal, 'hall'], header);
      assert.equal(anchor.mcBlock, 'minecraft:stone');
    }
  }
  const cellar = `floor low { at = -4b; height = 4b; ${cabin('hall : std.courtyard')} }
    set { at = (4b,-3b,2b); block = mark; }`;
  assert.deepEqual(
    compileUser(housed(cellar), undefined, rules).hooks!.anchors.map((a) => [a.id, a.position]),
    [
      ['desk', [-4.5, -2.4375, -6]],
      ['direct', [-7, 1, -7]],
    ],
  );
  for (const [body, code] of [
    [seat.replace('Spot', 'Missing'), 'hooks.unknown-schema'],
    [seat + seat, 'hooks.duplicate-id'],
  ] as const) {
    const result = compileFiles(turned('hall : std.courtyard', 90, body), undefined, rules);
    const fault = !result.ok && result.diagnostics.find((d) => d.code === code);
    assert.ok(fault && fault.file?.endsWith('target_room.ashfox') && fault.message.includes('A_1'));
  }
  const entry = 'anchor door : std.entry { at = (1b,1b,1b); normal = west; }';
  for (const [body, value] of [
    [seat.replace('(3.5b,', '(1.03125b,'), '(1.03125, 1.5625, 2)'],
    [seat.replace(',1.5625b,', ',1.03125b,'), '(3.5, 1.03125, 2)'],
    [seat.replace(',2b)', ',-0.03125b)'), '(3.5, 1.5625, -0.03125)'],
    [entry.replace('(1b,', '(1.5b,'), 'got 1.5'],
    [entry.replace(',1b,1b)', ',1.5b,1b)'), 'got 1.5'],
    [entry.replace(',1b)', ',1.5b)'), 'got 1.5'],
  ] as const) {
    const result = compileFiles(turned('hall', 90, body), undefined, rules);
    assert.ok(!result.ok && result.diagnostics[0]!.message.includes(value), value);
  }

  const product = compileInterior(
    `ashfox 1\nstructure truss_probe { size = (11b, 8b, 9b); palette { wall = stone_bricks; floor = oak_planks; door = oak_door(facing = south, half = lower, hinge = left, open = false); } floor ground { at = 0b; height = 7b; room hall { from = (1b, 1b); size = (9b, 7b); kind = hall; wall = wall; floor = floor; ceiling = floor; interior { dna { arch = rustic; } architecture { ceiling = open_truss; } } } facade hall.south { door { at = center; size = (1b, 2b); block = door; } } } }`,
  );
  const room = product.grid.interiors![0]!;
  assert.ok(room.ir.boxes.some((b) => b.fixture === 'truss'));
};

registerTest(
  (async () => {
    testInteriorTargetValidation();
    await testPlacedAnchorsAndOpenTruss();
    await testLoadsAndRecords();
    await testOrthogonalShellAndLosslessInteriorSplit();
    await testShowcaseInteriorsInGlb(showcaseEntryNames('structures'));
    console.log('structure lossless interior split tests ok');
  })(),
);
