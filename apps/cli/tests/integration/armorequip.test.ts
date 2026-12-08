import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as THREE from 'three';
import {
  compileDirectoryWorkspace,
  compileModelGlbBytes,
  openAssetProject,
  type ProjectDocument,
} from '@ashfox/engine-core';
import { loadModelGlbScene, type ModelGlbMetaOptions } from '@ashfox/render-core';
import { AshfoxEquipError } from '../../../../library/sdk/three/v185/armor';
import { collectAnchors } from '../../../../library/sdk/three/v185/helpers';
import { readInput } from '../../src/observe/read';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const CLI = path.join(REPO_ROOT, 'apps/cli/dist/ashfox.cjs');

const loadStdFiles = (): { path: string; source: string }[] => {
  const out: { path: string; source: string }[] = [];
  const walk = (dir: string, relPrefix: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, rel);
      else if (entry.name.endsWith('.ashfox')) {
        out.push({ path: `library/std/${rel}`, source: fs.readFileSync(full, 'utf8') });
      }
    }
  };
  walk(path.join(REPO_ROOT, 'library', 'std'), '');
  return out;
};

const STD_FILES = loadStdFiles();

const BIPED_HOST_SRC = `ashfox 1
model guard_host {
  import "std/model/rig/biped" as rig;
  settings { density = 16; forward = north; profile = creature; }
  skeleton = rig.BipedSkeleton;
  surface contract S { chart body box { coverage = opaque; } chart skull box { coverage = opaque; } material = opaque; }
  surface skin: S {
    material = opaque;
    texture atlas {
      density = 1; background = bg; background_alpha = 255;
      palette { bg = #181a1f; base = (#5b6472, #737e8f, #8e99ab); }
      chart body box { fill = base; roughness = 0.85; grain = soft; }
      chart skull box { fill = base; roughness = 0.85; grain = soft; }
    }
  }
  component Body {
    requires rig s: rig.BipedRig;
    requires surface k: S;
    bind bone chest to s.chest;
    bind bone head to s.head;
    geometry {
      bone chest { cube torso { origin = (-4u, 0u, -2u); size = (8u, 10u, 4u); surface = k.body; } }
      bone head { cube skull { origin = (-3u, 0u, -3u); size = (6u, 6u, 6u); surface = k.skull; } }
    }
  }
  use Body as body { s = rig.BipedRig; k = skin; }
  motion walk for rig.BipedRig {
    duration = 1.0s; fps = 24; loop = loop; rest_relative = true;
    track chest.rotation { key 0s = (0deg, 0deg, 0deg) smooth; key 0.5s = (0deg, 45deg, 0deg) smooth; key 1s = (0deg, 0deg, 0deg) smooth; }
    track head.rotation { key 0s = (0deg, 0deg, 0deg) smooth; key 0.5s = (0deg, 30deg, 0deg) smooth; key 1s = (0deg, 0deg, 0deg) smooth; }
  }
  motions = [walk];
}`;

const QUADRUPED_HOST_SRC = `ashfox 1
model horse_host {
  import "std/model/rig/quadruped" as rig;
  settings { density = 16; forward = north; profile = creature; }
  skeleton = rig.QuadrupedSkeleton;
  surface contract S { chart body box { coverage = opaque; } chart muzzle box { coverage = opaque; } material = opaque; }
  surface coat: S {
    material = opaque;
    texture atlas {
      density = 1; background = bg; background_alpha = 255;
      palette { bg = #181a1f; base = (#6e4d34, #876043, #a17655); }
      chart body box { fill = base; roughness = 0.85; grain = soft; }
      chart muzzle box { fill = base; roughness = 0.85; grain = soft; }
    }
  }
  component Body {
    requires rig s: rig.QuadrupedRig;
    requires surface k: S;
    bind bone spine to s.spine;
    bind bone head to s.head;
    geometry {
      bone spine { cube trunk { origin = (-4u, -3u, -6u); size = (8u, 6u, 12u); surface = k.body; } }
      bone head { cube muzzle { origin = (-2u, -2u, -4u); size = (4u, 4u, 6u); surface = k.muzzle; } }
    }
  }
  use Body as body { s = rig.QuadrupedRig; k = coat; }
  motion gallop for rig.QuadrupedRig {
    duration = 1.0s; fps = 24; loop = loop; rest_relative = true;
    track spine.rotation { key 0s = (0deg, 0deg, 0deg) smooth; key 0.5s = (25deg, 0deg, 0deg) smooth; key 1s = (0deg, 0deg, 0deg) smooth; }
  }
  motions = [gallop];
}`;

const makeArmorPieceSrc = (name: string, rigName: string, slot: string) => `ashfox 1
model ${name} {
  import "std/model/armor/slots" as armor_slots;
  settings { density = 16; forward = north; profile = prop; }
  skeleton = armor_slots.ArmorPieceSkeleton;
  surface contract S { chart plate box { coverage = opaque; } material = opaque; }
  surface steel: S {
    material = opaque;
    texture atlas {
      density = 1; background = bg; background_alpha = 255;
      palette { bg = #181a1f; base = (#8d96a6, #a7b1c2, #c2ccdd); }
      chart plate box { fill = base; roughness = 0.45; metallic = 0.85; grain = soft; }
    }
  }
  component Shell {
    requires rig s: armor_slots.ArmorPieceRig;
    requires surface k: S;
    bind bone root to s.root;
    geometry {
      bone root { cube shell { origin = (-4u, -1u, -4u); size = (8u, 7u, 8u); surface = k.plate; } }
    }
  }
  use Shell as shell { s = armor_slots.ArmorPieceRig; k = steel; }
  meta piece : std.ArmorPieceMeta {
    rig = "${rigName}";
    slot = "${slot}";
    clearance_u = 0.5;
    set_id = "test_set";
  }
}`;

interface CompiledModelFixture {
  readonly document: ProjectDocument;
  readonly glbMeta: ModelGlbMetaOptions;
  readonly glbBytes: Uint8Array;
}

const compileModelFixture = async (
  entryName: string,
  source: string,
): Promise<CompiledModelFixture> => {
  const filePath = `assets/models/${entryName}.ashfox`;
  const configuration = JSON.stringify({
    format: 'ashfox-workspace',
    version: 2,
    name: 'armor_equip_test',
    packages: [
      {
        name: 'models',
        root: 'assets/models',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          entries: [{ name: entryName, path: `${entryName}.ashfox` }],
          modules: [],
          dependencies: [],
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist' },
    exports: [],
  });
  const compiled = compileDirectoryWorkspace(configuration, [
    { path: filePath, source },
    ...STD_FILES,
  ]);
  assert.equal(compiled.ok, true, compiled.ok ? '' : JSON.stringify(compiled.diagnostics));
  if (!compiled.ok) throw new Error('compile failed');
  const prod = compiled.products[0];
  assert.ok(prod && prod.kind === 'model');
  const opened = openAssetProject({
    workspace: prod.workspace,
    entry: prod.entry,
    identity: { id: entryName, revision: 'r1', createdAt: '2026-01-01T00:00:00.000Z' },
  });
  assert.equal(opened.ok, true);
  if (!opened.ok) throw new Error('open failed');
  const glbMeta: ModelGlbMetaOptions = {
    hooks: prod.hooks,
    rigContract: prod.telemetry?.rigContract,
    rigSockets: prod.telemetry?.rigSockets,
  };
  const glbBytes = await compileModelGlbBytes(opened.project.document, {
    includeLods: false,
    ...glbMeta,
  });
  return { document: opened.project.document, glbMeta, glbBytes };
};

const assertWorldAligned = (a: THREE.Object3D, b: THREE.Object3D, label: string): void => {
  a.updateMatrixWorld(true);
  b.updateMatrixWorld(true);
  const pa = a.getWorldPosition(new THREE.Vector3());
  const pb = b.getWorldPosition(new THREE.Vector3());
  assert.ok(pa.distanceTo(pb) < 1e-4, `${label}: pos ${pa.toArray()} vs ${pb.toArray()}`);
  const qa = a.getWorldQuaternion(new THREE.Quaternion());
  const qb = b.getWorldQuaternion(new THREE.Quaternion());
  assert.ok(Math.abs(qa.dot(qb)) > 0.9999, `${label}: quat mismatch`);
};

const main = async (): Promise<void> => {
  const biped = await compileModelFixture('guard_host', BIPED_HOST_SRC);
  const quad = await compileModelFixture('horse_host', QUADRUPED_HOST_SRC);
  const helm = await compileModelFixture(
    'plate_helm',
    makeArmorPieceSrc('plate_helm', 'BipedRig', 'armor_head'),
  );
  const cuirass = await compileModelFixture(
    'plate_cuirass',
    makeArmorPieceSrc('plate_cuirass', 'BipedRig', 'armor_chest'),
  );
  const saddle = await compileModelFixture(
    'war_saddle',
    makeArmorPieceSrc('war_saddle', 'QuadrupedRig', 'armor_saddle'),
  );

  // 1. loadModelGlbScene mounts both GLB-byte and ProjectDocument equipment & animates with bones.
  const bipedHandle = await loadModelGlbScene(biped.document, {
    glbMeta: biped.glbMeta,
    equipment: {
      armor_head: { kind: 'glb', bytes: helm.glbBytes },
      armor_chest: { kind: 'document', document: cuirass.document, glbMeta: cuirass.glbMeta },
    },
  });
  try {
    const hostAnchors = collectAnchors(bipedHandle.gltfRoot);
    assert.equal(hostAnchors.armor_head!.children.length, 1);
    assert.equal(hostAnchors.armor_chest!.children.length, 1);
    const helmMount = collectAnchors(hostAnchors.armor_head!.children[0]!).mount!;
    const chestMount = collectAnchors(hostAnchors.armor_chest!.children[0]!).mount!;
    assertWorldAligned(helmMount, hostAnchors.armor_head!, 'biped helm rest');
    assertWorldAligned(chestMount, hostAnchors.armor_chest!, 'biped chest rest');

    const posAt0 = helmMount.getWorldPosition(new THREE.Vector3());
    bipedHandle.poseAt('walk', 0.5);
    assertWorldAligned(helmMount, hostAnchors.armor_head!, 'biped helm walk t=0.5');
    assertWorldAligned(chestMount, hostAnchors.armor_chest!, 'biped chest walk t=0.5');
    const quatAt05 = helmMount.getWorldQuaternion(new THREE.Quaternion());
    assert.ok(Math.abs(quatAt05.y) > 0.2, 'helm followed animated chest+head bone rotation');
    assert.ok(Number.isFinite(posAt0.x));
  } finally {
    bipedHandle.dispose();
  }

  // 2. Quadruped barding mount + gallop animation check.
  const quadHandle = await loadModelGlbScene(quad.document, {
    glbMeta: quad.glbMeta,
    equipment: { armor_saddle: { kind: 'glb', bytes: saddle.glbBytes } },
  });
  try {
    const qAnchors = collectAnchors(quadHandle.gltfRoot);
    assert.equal(qAnchors.armor_saddle!.children.length, 1);
    const saddleMount = collectAnchors(qAnchors.armor_saddle!.children[0]!).mount!;
    quadHandle.poseAt('gallop', 0.5);
    assertWorldAligned(saddleMount, qAnchors.armor_saddle!, 'quad saddle gallop t=0.5');
  } finally {
    quadHandle.dispose();
  }

  // 3. Fail-closed rejection in loadModelGlbScene (same SSOT validator as Three.js SDK).
  await assert.rejects(
    () =>
      loadModelGlbScene(biped.document, {
        glbMeta: biped.glbMeta,
        equipment: { armor_chest: { kind: 'glb', bytes: helm.glbBytes } },
      }),
    (e: unknown) => e instanceof AshfoxEquipError && e.code === 'equip.slot-mismatch',
  );
  await assert.rejects(
    () =>
      loadModelGlbScene(biped.document, {
        glbMeta: biped.glbMeta,
        equipment: { armor_saddle: { kind: 'glb', bytes: saddle.glbBytes } },
      }),
    (e: unknown) => e instanceof AshfoxEquipError && e.code === 'equip.unknown-socket',
  );

  // 4. CLI input contract & --equip argument validation.
  const parsed = readInput({
    file: 'knight.ashfox',
    equipment: { armor_head: 'helm.ashfox', armor_chest: 'cuirass.glb' },
  });
  assert.deepEqual(parsed.equipment, { armor_head: 'helm.ashfox', armor_chest: 'cuirass.glb' });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-equip-cli-'));
  try {
    const hostPath = path.join(tmp, 'guard.ashfox');
    fs.writeFileSync(hostPath, BIPED_HOST_SRC);
    const badSyntax = spawnSync(
      process.execPath,
      [CLI, 'render', hostPath, '--equip', 'noequals'],
      {
        encoding: 'utf8',
      },
    );
    assert.equal(badSyntax.status, 2);
    assert.match(badSyntax.stderr, /Expected --equip <slot>=<path-or-id>/);

    const dupFlag = spawnSync(
      process.execPath,
      [CLI, 'render', hostPath, '--equip', 'armor_head=a.glb', '--equip', 'armor_head=b.glb'],
      { encoding: 'utf8' },
    );
    assert.equal(dupFlag.status, 2);
    assert.match(dupFlag.stderr, /Duplicate --equip slot: armor_head/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  console.log(
    'armorequip: render-core GLB roundtrip, bone-following, fail-closed, and CLI checks ok',
  );
};

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
