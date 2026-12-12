import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as THREE from 'three';
import { compileModelGlbBytes, openAssetProject, type ProjectDocument } from '@ashfox/engine-core';
import { compileDirectoryWorkspace } from '../../../../packages/engine-core/tests/support/camera';
import { loadModelGlbScene, type ModelGlbMetaOptions } from '@ashfox/render-core';
import { AshfoxEquipError, collectAnchors } from '../../../../library/sdk/three/adapters/v185';
import { collectMemoryDependencies, sealObservation } from '../../src/observe/prepare';
import { resolveRenderEquipment } from '../../src/observe/equipment';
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
    version: 1,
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

const patchGlbSceneArmorExtras = (glb: Uint8Array, armorValue: unknown): Uint8Array => {
  const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  const jsonLen = view.getUint32(12, true);
  const jsonText = new TextDecoder().decode(glb.subarray(20, 20 + jsonLen));
  const doc = JSON.parse(jsonText) as {
    scenes: { extras?: { ashfox?: Record<string, unknown> } }[];
  };
  doc.scenes[0]!.extras = {
    ...(doc.scenes[0]!.extras ?? {}),
    ashfox: { ...(doc.scenes[0]!.extras?.ashfox ?? {}), armor: armorValue },
  };
  const encoded = new TextEncoder().encode(JSON.stringify(doc));
  const paddedLen = (encoded.length + 3) & ~3;
  const binTail = glb.subarray(20 + jsonLen);
  const out = new Uint8Array(20 + paddedLen + binTail.length);
  const outView = new DataView(out.buffer);
  out.set(glb.subarray(0, 12), 0);
  outView.setUint32(8, out.length, true);
  outView.setUint32(12, paddedLen, true);
  outView.setUint32(16, 0x4e4f534a, true);
  out.set(encoded, 20);
  out.fill(0x20, 20 + encoded.length, 20 + paddedLen);
  out.set(binTail, 20 + paddedLen);
  return out;
};

const PLAIN_WEAPON_SRC = `ashfox 1
model plain_weapon {
  settings { density = 16; forward = north; profile = prop; }
  rig contract W { joint root { parent = none; role = root; channels = rotation; } }
  skeleton WS implements W { bind root { parent_origin = (0u, 0u, 0u); } }
  skeleton = WS;
  surface contract S { chart blade box { coverage = opaque; } material = opaque; }
  surface iron: S {
    material = opaque;
    texture atlas {
      density = 1; background = bg; background_alpha = 255;
      palette { bg = #181a1f; base = (#8d96a6, #a7b1c2, #c2ccdd); }
      chart blade box { fill = base; roughness = 0.4; metallic = 0.9; grain = soft; }
    }
  }
  component Blade {
    requires rig s: W;
    requires surface k: S;
    bind bone root to s.root;
    geometry { bone root { cube b { origin = (-1u, 0u, -1u); size = (2u, 10u, 2u); surface = k.blade; } } }
  }
  use Blade as blade { s = W; k = iron; }
}`;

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
  // Malformed GLB extras.ashfox.armor must be rejected fail-closed; plain weapon still mounts.
  const malformedHelmGlb = patchGlbSceneArmorExtras(helm.glbBytes, {
    rig: '',
    slot: 'armor_head',
    clearanceU: 0.5,
  });
  await assert.rejects(
    () =>
      loadModelGlbScene(biped.document, {
        glbMeta: biped.glbMeta,
        equipment: { armor_head: { kind: 'glb', bytes: malformedHelmGlb } },
      }),
    (e: unknown) => e instanceof AshfoxEquipError && e.code === 'equip.malformed-armor',
  );
  const plainWeapon = await compileModelFixture('plain_weapon', PLAIN_WEAPON_SRC);
  const weaponHandle = await loadModelGlbScene(biped.document, {
    glbMeta: biped.glbMeta,
    equipment: { main_hand: { kind: 'glb', bytes: plainWeapon.glbBytes } },
  });
  assert.equal(collectAnchors(weaponHandle.gltfRoot).main_hand!.children.length, 1);
  weaponHandle.dispose();

  // 4. Memory source reachability across host + equipped roots (no bypass for unrelated files).
  const sharedModSrc = `ashfox 1\nmodule shared_pal { export design shared { pad: length = 1u; } }\n`;
  const helmWithDepSrc = makeArmorPieceSrc('plate_helm', 'BipedRig', 'armor_head').replace(
    'import "std/model/armor/slots" as armor_slots;',
    'import "std/model/armor/slots" as armor_slots;\n  import "./shared_pal.ashfox" as shared_pal;',
  );
  const memFiles = { 'plate_helm.ashfox': helmWithDepSrc, 'shared_pal.ashfox': sharedModSrc };
  sealObservation({
    source: BIPED_HOST_SRC,
    name: 'guard_host.ashfox',
    files: memFiles,
    equipment: { armor_head: 'plate_helm.ashfox' },
  });
  assert.deepEqual(Object.keys(collectMemoryDependencies(memFiles, 'plate_helm.ashfox')), [
    'shared_pal.ashfox',
  ]);
  assert.throws(
    () =>
      sealObservation({
        source: BIPED_HOST_SRC,
        name: 'guard_host.ashfox',
        files: { ...memFiles, 'unrelated.ashfox': sharedModSrc },
        equipment: { armor_head: 'plate_helm.ashfox' },
      }),
    /Memory sources must all be reachable/,
  );
  assert.throws(
    () =>
      sealObservation({
        source: BIPED_HOST_SRC,
        name: 'guard_host.ashfox',
        files: { 'unrelated.ashfox': sharedModSrc },
        equipment: {},
      }),
    /Memory sources must all be reachable/,
  );

  // 5. CLI input contract & --equip argument validation.
  const parsed = readInput({
    file: 'knight.ashfox',
    equipment: { armor_head: 'helm.ashfox', armor_chest: 'cuirass.glb' },
  });
  assert.deepEqual(parsed.equipment, { armor_head: 'helm.ashfox', armor_chest: 'cuirass.glb' });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-equip-cli-'));
  try {
    const hostPath = path.join(tmp, 'guard.ashfox');
    fs.writeFileSync(hostPath, BIPED_HOST_SRC);
    fs.writeFileSync(path.join(tmp, 'helm.glb'), helm.glbBytes);
    for (const slot of ['__proto__', 'constructor', 'unknown_slot']) {
      const equipment = await resolveRenderEquipment(
        readInput(
          JSON.parse(JSON.stringify({ file: hostPath, equipment: { [slot]: 'helm.glb' } })),
        ),
        CLI,
        new AbortController().signal,
      );
      await assert.rejects(
        loadModelGlbScene(biped.document, { glbMeta: biped.glbMeta, equipment }),
        (e: unknown) => e instanceof AshfoxEquipError && e.code === 'equip.unknown-socket',
      );
      for (const fromJson of [false, true]) {
        const reply = spawnSync(
          process.execPath,
          [
            CLI,
            'render',
            ...(fromJson ? ['--input-json'] : [hostPath, '--equip', `${slot}=missing.glb`]),
          ],
          {
            encoding: 'utf8',
            input: fromJson
              ? JSON.stringify({ file: hostPath, equipment: { [slot]: 'missing.glb' } })
              : undefined,
            timeout: 120_000,
          },
        );
        assert.equal(reply.status, 2, reply.stderr);
        assert.match(reply.stderr, /Equipment file not found:/);
      }
      const duplicate = spawnSync(
        process.execPath,
        [CLI, 'render', '--input-json', '--equip', `${slot}=helm.glb`],
        {
          encoding: 'utf8',
          input: JSON.stringify({ file: hostPath, equipment: { [slot]: 'helm.glb' } }),
          timeout: 120_000,
        },
      );
      assert.equal(duplicate.status, 2, duplicate.stderr);
      assert.ok(duplicate.stderr.includes(`Duplicate equipment slot: ${slot}`));
    }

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
