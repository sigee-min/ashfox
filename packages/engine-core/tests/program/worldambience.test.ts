import { kitReferences } from '../../src/compiler/world/dressing/kits';
import { testKits } from '../support/fixtures';
import assert from 'node:assert/strict';
import type { WorldAmbienceWire } from '../../../../packages/library/sdk/spec/ambience';
import { compileGamePack } from '@ashfox/asset-build';
import { readGameAssetManifest } from '../../../asset-build/src/packs/game/read';
import type { Artifact, CatalogAsset } from '../../../asset-build/src/bundle/contract';
import { WorldInputError } from '../../src/project/world';
import { buildWorldManifestJson } from '../../src/export/targets/gltf/world/worldChunk';
import { readWorldManifest } from '../../src/export/targets/gltf/world/worldManifest';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import { STD_LOOK_LIBRARY } from '../support/look';
import { compileShowcaseWorld } from '../support/showworld';
import { showcaseEntryNames } from '../support/showcasecache';
import { linkedRooms, trafficProbe, streamProbe } from '../support/acoustic';
import { district } from '../support/district';
import {
  assertWorldResidentModels,
  resolveWorldModelImports,
} from '../../src/compiler/directory/worldResidents';

const STD_FILES = new Map(
  [...STD_LOOK_LIBRARY].map(([spec, source]) => {
    const path = virtualLibraryLogicalPath(spec);
    return [path, { path, source }];
  }),
);

const assertEnclosureAndBedInvariants = (worldId: string, amb: WorldAmbienceWire): void => {
  for (let i = 0; i < amb.enclosures.length; i += 1) {
    const enc = amb.enclosures[i]!;
    assert.ok(enc.openness >= 0 && enc.openness <= 1, `${worldId} ${enc.id} openness`);
    for (const j of enc.adjacent) {
      assert.ok(amb.enclosures[j]!.adjacent.includes(i), `${worldId} symmetric adj ${i}<->${j}`);
    }
  }
  for (const bed of amb.beds) {
    for (const enc of amb.enclosures) {
      const overlaps =
        bed.min[0] <= enc.max[0] &&
        bed.max[0] >= enc.min[0] &&
        bed.min[1] <= enc.max[1] &&
        bed.max[1] >= enc.min[1] &&
        bed.min[2] <= enc.max[2] &&
        bed.max[2] >= enc.min[2];
      assert.ok(!overlaps, `${worldId} bed ${bed.seed} must not overlap enclosure ${enc.id}`);
    }
  }
};

const assertRoleEnclosures = (amb: WorldAmbienceWire): void => {
  for (const [building, space] of [
    ['guest', 'timber_room'],
    ['smith', 'stone_hall'],
    ['shrine', 'stone_hall'],
  ] as const) {
    const index = (room: string) =>
      amb.enclosures.findIndex((e) => e.id === `court/${building}/${room}`);
    const hall = amb.enclosures[index('reception')];
    const closet = amb.enclosures[index('closet')];
    assert.ok(hall && hall.space === space && hall.openness > 0, building);
    assert.ok(closet && closet.space === 'small_chamber' && closet.openness > 0, building);
    assert.deepEqual(hall.adjacent, [index('closet')]);
    assert.deepEqual(closet.adjacent, [index('reception')]);
  }
};

const assertMissingStreetwallModel = (
  w: ReturnType<typeof compileShowcaseWorld>,
  entryPath: string,
): void => {
  // A generated streetwall settlement has no authored settlement block.
  const wall = w.source.boulevards[0]?.streetwall;
  assert.ok(wall);
  const life = w.worldState.life!;
  const flock = life.flocks[0];
  assert.ok(flock);
  const renamed = {
    ...w,
    worldState: {
      ...w.worldState,
      life: {
        ...life,
        flocks: [
          { ...flock, model: 'zebra', settlement: 'elsewhere' },
          { ...flock, model: 'albatross' },
        ],
      },
    },
  };
  const unit = {
    ...w.source,
    entryImports: w.source.entryImports.filter((i) => i.kind === 'structure'),
  };
  const models = resolveWorldModelImports(unit, entryPath, () => undefined);
  assert.throws(
    () =>
      assertWorldResidentModels(unit, renamed, entryPath, models, kitReferences(testKits).stamps),
    (error) => {
      assert.ok(error instanceof WorldInputError);
      assert.equal(error.detail.code, 'world.import');
      assert.match(error.message, /missing albatross/);
      assert.deepEqual(error.detail.span, wall.span);
      return true;
    },
  );
};

// Every showcase world compiles an ambience section from rules alone.
const testAllShowcaseWorlds = (): {
  readonly chambers: ReturnType<typeof compileShowcaseWorld>;
  readonly manifestJson: string;
  readonly amb: WorldAmbienceWire;
} => {
  const shapes = { point: 0, box: 0, polyline: 0 };
  const allPresets = new Set<string>();
  const chambers = linkedRooms();
  const traffic = trafficProbe();
  assertMissingStreetwallModel(traffic, 'worlds/avenue.ashfox');
  const manifestJson = buildWorldManifestJson(chambers, [], false, []);
  const roomAmb = readWorldManifest(JSON.parse(manifestJson)).ambience!;
  assertRoleEnclosures(roomAmb);
  const heroes = showcaseEntryNames('worlds').map(compileShowcaseWorld);
  for (const w of [...heroes, chambers, traffic, streamProbe(), district()]) {
    const id = w.id;
    const json = buildWorldManifestJson(w, [], false, []);
    const parsed = readWorldManifest(JSON.parse(json));
    assert.ok(parsed.ambience, `${id} manifest carries ambience`);
    const amb = parsed.ambience;
    assert.ok(amb.beds.length > 0, id);
    if (!heroes.includes(w)) assert.ok(amb.emitters.length > 0 && amb.enclosures.length > 0, id);
    assert.equal(
      Object.keys(amb.reverb ?? {}).length,
      new Set(amb.enclosures.map((e) => e.space)).size,
      `${id} reverb map`,
    );
    for (const e of amb.emitters) {
      shapes[e.shape] += 1;
      allPresets.add(e.preset);
    }
    for (const b of amb.beds) allPresets.add(b.preset);
    assertEnclosureAndBedInvariants(id, amb);
  }
  assert.ok(shapes.point > 0 && shapes.box > 0 && shapes.polyline > 0, 'all 3 emitter shapes');
  for (const required of [
    'river_flow',
    'ocean_surf',
    'hearth_fire',
    'plaza_crowd',
    'fountain_splash',
    'tavern_murmur',
    'chapel_hush',
    'forge',
    'street_traffic',
    'cbd_hum',
    'room_tone_stone_hall',
    'room_tone_timber_room',
    'room_tone_small_chamber',
  ]) {
    assert.ok(allPresets.has(required), `worlds emit preset ${required}`);
  }
  return { chambers, manifestJson, amb: roomAmb };
};

const assertClosedWorldAmbience = (manifestJson: string): void => {
  // Hard-cut fail-closed rejections.
  const baseDoc = JSON.parse(manifestJson) as Record<string, unknown>;
  const legacyKey = ['sound', 'Zones'].join('');
  const withLegacy = structuredClone(baseDoc) as {
    worldState: { life: Record<string, unknown> };
  };
  withLegacy.worldState.life[legacyKey] = [];
  assert.throws(() => readWorldManifest(withLegacy), /World manifest:/, 'rejects retired field');

  const withUnknownAmb = structuredClone(baseDoc) as { ambience: Record<string, unknown> };
  withUnknownAmb.ambience.bogus = 1;
  assert.throws(() => readWorldManifest(withUnknownAmb), /World manifest:/, 'rejects unknown key');

  const withDangling = structuredClone(baseDoc) as {
    ambience: { presets: Record<string, unknown> };
  };
  const firstPreset = Object.keys(withDangling.ambience.presets)[0]!;
  delete withDangling.ambience.presets[firstPreset];
  assert.throws(() => readWorldManifest(withDangling), /World manifest:/, 'rejects missing preset');

  const withOverlappingBed = structuredClone(baseDoc) as {
    ambience: {
      enclosures: { min: number[]; max: number[] }[];
      beds: { min: number[]; max: number[] }[];
    };
  };
  withOverlappingBed.ambience.beds[0]!.min = [...withOverlappingBed.ambience.enclosures[0]!.min];
  withOverlappingBed.ambience.beds[0]!.max = [...withOverlappingBed.ambience.enclosures[0]!.max];
  assert.throws(
    () => readWorldManifest(withOverlappingBed),
    /World manifest:/,
    'rejects bed intersecting enclosure',
  );
};

const testWorldManifestAndPack = async (): Promise<void> => {
  const { chambers: world, manifestJson, amb } = testAllShowcaseWorlds();
  assertClosedWorldAmbience(manifestJson);
  // Game pack emits every referenced preset sound layer + reverb IR as kind: 'sound'.
  const manifestBytes = new TextEncoder().encode(manifestJson);
  const worldMetaPath = 'assets/world.chambers/chambers.world.json';
  const catalog: readonly CatalogAsset[] = [
    {
      id: 'world.chambers',
      kind: 'world',
      directory: 'assets/world.chambers',
      files: [
        { path: worldMetaPath, sha256: '0'.repeat(64), byteLength: manifestBytes.byteLength },
      ],
      metadata: {
        size: world.heightfield.size,
        chunkSize: world.heightfield.chunkSize,
        chunkCount: world.heightfield.chunksPerAxis * world.heightfield.chunksPerAxis,
        seaLevel: world.heightfield.seaLevel,
        settlementCount: world.settlements.length,
        roadCount: world.roads.length,
        riverCount: world.rivers.length,
        scatterCount: world.scatters.length,
      },
    },
  ];
  const artifacts: readonly Artifact[] = [{ path: worldMetaPath, bytes: manifestBytes }];
  const pack = {
    name: 'ambience_pack',
    format: 'game_assets',
    directory: 'packs/ambience',
    unitsPerMeter: 1,
    pixelsPerUnit: 16,
    spriteFilter: 'nearest',
    audio: 'wav',
    archive: false,
    assets: [{ id: 'chambers', source: 'world.chambers', path: 'chambers' }],
  } as const;
  await assert.rejects(compileGamePack(pack, catalog, artifacts), { code: 'pack.ambience-source' });
  const packFiles = await compileGamePack(pack, catalog, artifacts, undefined, {
    ambienceSources: STD_FILES,
  });
  const gameManifestFile = packFiles.find(
    (f) => f.path.endsWith('/manifest.json') || f.path === 'manifest.json',
  );
  assert.ok(gameManifestFile, 'manifest.json emitted');
  const gameManifest = readGameAssetManifest(
    JSON.parse(new TextDecoder().decode(gameManifestFile.bytes)),
  );
  const soundIds = new Set(gameManifest.assets.filter((a) => a.kind === 'sound').map((a) => a.id));
  for (const preset of Object.values(amb.presets)) {
    for (const layer of preset!.layers) {
      assert.ok(soundIds.has(layer.sound), `game pack emits preset sound ${layer.sound}`);
    }
  }
  for (const reverbId of Object.values(amb.reverb ?? {})) {
    assert.ok(soundIds.has(reverbId!), `game pack emits reverb IR ${reverbId}`);
  }
};

const pending = testWorldManifestAndPack().then(() => {
  console.log('worldambience tests ok');
});
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (bucket) bucket.push(pending);
else {
  pending.catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
