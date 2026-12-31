import { regionalBlocksFromPack } from '../../../library/sdk/three/core/regionalSource';
import { encodeGlbContainer } from '../../../engine-core/src/export/targets/gltf/mesh/glb';
import { installTestPoseModule } from '../support/pose';
import * as sampler from '../../../library/sdk/three/core/pose';
import assert from 'node:assert/strict';
import vectors from '../../../engine-core/tests/fixtures/pose.json';
import {
  bindAim,
  bindGrip,
  bindReaction,
  buildRigJointIndex,
  evaluateAssetQuality,
  evaluatePose,
  emptyHooksDocument,
  readGlbAshfoxMeta,
  type CrowdBatMetadata,
  type ModelArmorMeta,
  type ModelRigMeta,
} from '../../../engine-core/src';
import type { GltfDocument, GltfNode } from '../../../engine-core/src/export/targets/gltf/contract';
import { appendHooksToGltfDocument } from '../../../engine-core/src/export/targets/gltf/hooksEmit';
import { compileGamePack } from '../../../asset-build/src/packs/game/compile';
import { readGameAssetManifest } from '../../../asset-build/src/packs/game/read';
import { digest } from '../../../asset-build/src/shared/digest';
import type { CatalogAsset } from '../../../asset-build/src/bundle/contract';
import {
  exportModelProductToGlb as exportProductGlb,
  makeDirectoryConfig,
} from '../../../engine-core/tests/project/harness';
import {
  armorJoints,
  bipedSource,
  compileActors,
  quadrupedSource,
  rigImport,
} from '../../../engine-core/tests/support/actors';
import { compileDirectoryWorkspace } from '../../../engine-core/tests/support/camera';
import {
  decodePrimitive,
  glbDecoderReady,
  parseGlb,
  readAccessor,
} from '../../../engine-core/tests/support/glb';
import { registerTest } from '../../../engine-core/tests/support/pending';
import { loadStdLibsCached } from '../../../engine-core/tests/support/stdlibs';
import {
  assertValidGlb as validateGlb,
  parseGlbJson,
  SELF_CONTAINED_GLB_OPTIONS,
} from '../../../engine-core/tests/export/fixture';

const exportModelProductToGlb = async (
  prod: Extract<
    Extract<ReturnType<typeof compileDirectoryWorkspace>, { ok: true }>['products'][number],
    { kind: 'model' }
  >,
) => {
  const { bytes } = await exportProductGlb(prod, {
    modelPath: prod.entry.entryName,
    exportOptions: {
      hooks: prod.hooks,
      rigContract: prod.telemetry?.rigContract,
      rigSockets: prod.telemetry?.rigSockets,
    },
  });
  return { bytes, gltf: parseGlbJson<GltfDocument>(bytes) };
};

const assertBoneParentedAnchor = (
  gltf: GltfDocument,
  socketId: string,
  expectedBone: string,
  expectedSchema: string,
  label: string,
): void => {
  const anchorIdx = gltf.nodes.findIndex((n) => n.name === `anchor_${socketId}`);
  assert.ok(anchorIdx >= 0, `${label}: missing anchor_${socketId}`);
  const boneIdx = gltf.nodes.findIndex(
    (n) =>
      (n.extras?.ashfoxId === expectedBone || n.name === expectedBone) &&
      (n.extras?.ashfoxKind === undefined || n.extras.ashfoxKind === 'bone'),
  );
  assert.ok(boneIdx >= 0 && gltf.nodes[boneIdx]!.children?.includes(anchorIdx), label);
  const hook = gltf.nodes[anchorIdx]!.extras?.ashfox?.hook as { schema?: string } | undefined;
  assert.equal(hook?.schema, expectedSchema, label);
};

const armorPieceSource = (rig: string, slot: string, clearance: number, setId?: string) => `ashfox 1
model test_piece {
  import "std/model/armor/slots" as armor_slots;
  import "std/model/grain" as grains;
  ${rigImport(rig)}
  resource PieceSurface : surface_contract { chart plate { layout = box; coverage = opaque; } material = opaque; }
  surface plate_skin: PieceSurface {
    material = opaque;
    texture atlas {
      density = 2; background = bg; background_alpha = 255;
      palette { bg = #1e2028; steel = (#606a78, #8c98a8, #c4d0df); }
      chart plate { layout = box; fill = steel; grain = grains.soft; }
    }
  }
  component Shell {
    requires rig skeleton: armor_slots.ArmorPieceRig; requires surface skin: PieceSurface;
    bind bone root to skeleton.root;
    geometry { bone root { cube shell { at = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.plate; } } }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = armor_slots.ArmorPieceSkeleton;
  use shell : Shell { skeleton = armor_slots.ArmorPieceRig; skin = plate_skin; }
  meta armor : std.ArmorPieceMeta { rig = "${rig}"; slot = "${slot}"; clearance_u = ${clearance}; ${setId ? `set_id = "${setId}";` : ''} }
}`;

registerTest(
  (async () => {
    let eventIds: string[] | undefined;
    for (const fps of [24, 60]) {
      const motion = `
        motion swing : biped.BipedRig { purpose = action; duration = 2s; fps = ${fps}; loop = loop;
          layer l : biped_walk {}
          cue 0s..1s event "hold" as grip_window;
          cue 0.5s..1s event "blade" at weapon_tip as hit_window id strike { power = 3; }
          cue 1s sound "whoosh" at weapon_tip;
          cue 1s vfx "slash" at weapon_tip;
          cue 1s..1.5s event "dodge" as cancel_window;
          ${fps === 60 ? 'cue 1.8s event "turret" id chamber;' : ''}
          cue 2s event "bolt" as reload_insert;
        } motions = [strike = swing];`;
      const [strike] = compileActors({ strike: bipedSource('BipedSkeleton', 'strike', motion) });
      const { gltf } = await exportModelProductToGlb(strike!);
      const cues = gltf.animations![0]!.extras!.ashfoxCues!.filter((c) => c.eventId !== 'chamber');
      const ids = cues.map((c) => c.eventId);
      if (eventIds) assert.deepEqual(ids, eventIds);
      eventIds = ids;
      assert.equal(
        cues.map((c) => `${c.semantic}:${c.edge}@${c.phase}`).join(' '),
        'grip_window:open@0 footstep:point@0.02 hit_window:open@0.25 grip_window:close@0.5 hit_window:close@0.5 cancel_window:open@0.5 ' +
          'sound_cue:point@0.5 vfx_trigger:point@0.5 footstep:point@0.52 cancel_window:close@0.75 reload_insert:point@1',
      );
      assert.equal(cues.find((c) => c.eventId === 'strike')?.payload?.power, 3);
    }
    {
      let motions = '';
      for (const [name, angle] of Object.entries({ faceonly: null, rest: 0, turn: 30 })) {
        motions += `motion ${name} : biped.BipedRig {
          purpose = action; loop = once; duration = 1s; fps = 30;
          ${angle === null ? '' : `track head.rotation { key 0s = (0,0,0) linear; key 1s = (0,${angle}deg,0) linear; }`}
          expression face { at 0s = neutral; at 0.5s = happy; }
        }`;
      }
      motions += ' motions = [faceonly = faceonly, still = rest, wave = turn];';
      const source = bipedSource('BipedSkeleton', 'crowdtest', motions);
      const [actor] = compileActors({
        crowdtest: source.replace('settings {', 'settings { crowd = true;'),
      });
      const { bytes, files } = await exportProductGlb(actor!, {
        exportOptions: { includeLods: false },
      });
      const glb = parseGlbJson<GltfDocument>(bytes);
      const sidecar = files.find((f) => f.path.endsWith('.bat.json'));
      assert.ok(sidecar?.kind === 'json');
      const bat: CrowdBatMetadata = JSON.parse(sidecar.text);
      let row = 0;
      for (const { name, channels, extras } of glb.animations!) {
        const action = extras!.ashfoxActions![0]!;
        const clip = bat.clips[action]!;
        const moving = channels.some((c) => !glb.nodes[c.target.node]!.extras?.ashfoxPatch);
        assert.equal(moving, action === 'wave');
        assert.deepEqual(
          [clip.clipId, clip.startRow, clip.frameCount, clip.durationSeconds],
          [name, row, moving ? 31 : 1, 1],
        );
        row += clip.frameCount;
      }
      assert.equal(bat.height, 33);
      const [shared] = compileActors({
        crowdtest: source.replaceAll('purpose = action;', 'set = faces; purpose = action;'),
      });
      const result = await exportProductGlb(shared!, { exportOptions: { includeLods: false } });
      const file = result.files.find((f) => f.path.endsWith('.motion.glb'));
      assert.ok(file?.kind === 'binary');
      installTestPoseModule();
      const faces = sampler.readPoseRig(file.data, null);
      for (const missing of ['', '/face', '/happy']) {
        const { doc, binBytes } = parseGlb<GltfDocument>(result.bytes);
        for (const node of doc.nodes) {
          node.children?.reverse();
          if (node.extras?.ashfoxPatch) {
            node.name = 'patch';
            if (missing) node.extras.ashfoxId = node.extras.ashfoxId!.replace(missing, '/other');
          }
        }
        const rig = sampler.readPoseRig(binBytes, [], doc);
        const bind = () => sampler.joinPoseRigs(rig, [faces]);
        if (missing) assert.throws(bind, /missing motion expression/);
        else sampler.evaluatePose(bind(), 'faceonly', 0.5);
      }
    }
    const [hearth] = compileActors({
      fireplace: loadStdLibsCached().get('std/asset/furniture/fireplace')!,
    });
    const { gltf, bytes: fire } = await exportModelProductToGlb(hearth!);
    const owner = hearth!.hooks!.anchors.find((a) => a.capability?.kind === 'ownership');
    assert.equal(owner?.capability?.target, 'glow');
    const glow = new Set<number>();
    for (const node of gltf.nodes) {
      if (node.mesh === undefined || node.extras?.ashfoxTier === 2) continue;
      for (const { material } of gltf.meshes![node.mesh]!.primitives) {
        const surface = gltf.materials![material!]!;
        const volume = surface.extras?.ashfoxEmissionOnly;
        assert.equal(node.extras?.ashfoxCastShadow === false, !!volume, surface.name);
        if (surface.emissiveFactor) glow.add(volume?.gain ?? 0);
      }
    }
    assert.deepEqual(glow, new Set([0, 12000]), 'solid embers and luminous flames');
    const actors = new Map(compileActors().map((p) => [p.entry.entryName, p]));
    const footman = await exportModelProductToGlb(actors.get('bipedskeleton')!);
    for (const [slotId, boneId] of Object.entries(armorJoints('biped'))) {
      assertBoneParentedAnchor(footman.gltf, slotId, boneId, 'rig.socket', 'bipedskeleton');
    }
    const zones = actors.get('bipedskeleton')!.hooks!.colliders!.hitzones!;
    const model = sampler.readPoseRig(footman.bytes, zones);
    const seconds = new Float64Array([0.35, 0.1, 0.35]);
    const clip = model.clips.findIndex(
      (c) => c.name === 'biped_walk' || c.actions.includes('biped_walk'),
    );
    const instance = [2, 0, 0, 0, 0, 3, 0, 0, 0, 0, 1, 0, 4, 1, 0, 1];
    const rows = model.samples(
      new Uint32Array(3).fill(clip),
      seconds,
      new Float32Array([...instance, ...instance, ...instance]),
    );
    for (const [i, t] of seconds.entries()) {
      const pose = sampler.evaluatePose(model, 'biped_walk', t);
      const hit = sampler.hitzonesAt(pose, instance).flatMap((z) => z.transform);
      const expected = new Float32Array([...pose.local, ...pose.world, ...hit]);
      assert.deepEqual(rows.subarray(i * expected.length, (i + 1) * expected.length), expected);
    }
    const late = sampler.evaluatePose(model, 'biped_walk', seconds[0]!);
    for (const { transform } of sampler.hitzonesAt(late!, instance))
      assert.ok(sampler.poseHit(late!, instance, transform.slice(12, 15)));
    assert.throws(() =>
      sampler.hitzonesAt(
        late!,
        instance.map(() => 0),
      ),
    );
    assert.throws(() => sampler.readPoseRig(footman.bytes, [{ ...zones[0]!, bone: 'missing' }]));
    assert.deepEqual(new Set(zones.map((z) => z.shape)), new Set(['box', 'sphere', 'capsule']));
    for (const z of zones) {
      const i = footman.gltf.nodes.findIndex((n) => n.name === 'hitzone_' + z.id);
      const bone = footman.gltf.nodes.find((n) => n.name === z.bone);
      assert.ok(bone?.children?.includes(i));
      const pos = footman.gltf.nodes[i]!.translation ?? [0, 0, 0];
      assert.ok(pos.every((v, axis) => Math.abs(v - z.localCenter[axis]!) < 0.0001));
      assert.ok((z.size ?? [z.radius!, z.height ?? 1]).every((v) => v > 0));
    }
    const joint = (doc: GltfDocument, id: string) =>
      doc.nodes.find((n) => n.extras?.ashfoxId === id)?.extras?.ashfox;
    assert.deepEqual(joint(footman.gltf, 'left_hand'), {
      id: 'left_hand',
      parentId: 'left_forearm',
      role: 'end_limb',
      limb: 'arm',
      side: 'left',
    });
    assert.equal(joint(footman.gltf, 'weapon')?.attachment, 'held');
    const rest = { position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] } as const;
    const bones = footman.gltf.nodes.filter((n) => n.extras?.ashfox?.role);
    const base = Object.fromEntries(
      bones.map(({ name, translation: [x, y, z] = rest.position }) => [
        name!,
        { ...rest, position: [16 * x, 16 * y, 16 * z] as const },
      ]),
    );
    const rig = buildRigJointIndex(
      bones.map((n) => ({
        ...n.extras!.ashfox,
        id: n.name!,
        parentId: n.extras!.ashfox!.parentId!,
        channels: ['rotation', 'position'],
        restRotation: rest.rotation,
        restScale: rest.scale,
        restPosition: base[n.name!]!.position,
      })),
    );
    const aim = { ...vectors.aim, apply: bindAim(rig) };
    const posed = evaluatePose(rig, { base, aim });
    for (const [id, xy] of Object.entries(aim.degreesXY)) {
      const [x, y, , w] = posed.local[id]!.rotation;
      const k = (360 * Math.acos(w)) / Math.PI / Math.hypot(x, y);
      assert.ok(Math.hypot(x * k - xy[0]!, y * k - xy[1]!) < 1e-5);
    }
    const r = vectors.reaction;
    const head = (x: number, deg: number, yaw = false) => {
      const a = (deg * Math.PI) / 360;
      return {
        head: {
          ...rest,
          position: [x, 0, 0] as const,
          rotation: [yaw ? 0 : Math.sin(a), yaw ? Math.sin(a) : 0, 0, Math.cos(a)] as const,
        },
      };
    };
    const apply = bindReaction(
      rig,
      head(r.referenceX, r.referencePitch),
      head(r.sampleX, r.samplePitch),
    );
    for (const { weight, x, xyzw } of r.samples) {
      const { local } = evaluatePose(rig, {
        base: head(0, r.baseYaw, true),
        reactions: new Map([['impact', { apply, weight }]]),
      });
      assert.equal(local.head!.position[0], x);
      assert.ok(local.head!.rotation.every((v, i) => Math.abs(v - xyzw[i]!) < 1e-7));
    }
    const walk = footman.gltf.animations?.find((a) =>
      a.extras?.ashfoxActions?.includes('biped_walk'),
    )?.extras;
    assert.equal(walk?.ashfoxPurpose, 'stride');
    assert.ok(walk!.ashfoxTravel!.cycle.translation[2] < 0);
    assert.ok(walk!.ashfoxTravel!.contacts.left_foot?.length);
    for (const [path, shut] of [
      ['melee/sentinel', 1.65],
      ['villager', 2.16],
      ['infected/drifter', 2.16],
    ] as const) {
      const name = path.split('/').at(-1)!;
      const [actor] = compileActors({ [name]: loadStdLibsCached().get('std/asset/folk/' + path)! });
      const { bytes } = await exportProductGlb(actor!, { exportOptions: { includeLods: true } });
      const exported = parseGlbJson<GltfDocument>(bytes);
      const ambient = exported.animations!.find((a) =>
        a.extras?.ashfoxActions?.includes('ambient'),
      )!;
      await glbDecoderReady;
      const { doc: scene, bin } = parseGlb(bytes);
      const tier = exported.nodes.find((node) => node.extras?.ashfoxTier === 1)!;
      const joints = exported.skins![tier.skin!]!.joints.map((i) => exported.nodes[i]!.name);
      for (const foot of ['left_foot', 'right_foot']) assert.ok(joints.includes(foot), name);
      const far = scene.nodes.find((n) => n.extras?.ashfoxTier === 2)!;
      const { positions, indices } = decodePrimitive(scene, bin, far, 0);
      assert.ok(indices.length / 3 <= 60);
      const heights = positions.filter((_, i) => i % 3 === 1);
      assert.ok(Math.abs(Math.min(...heights)) < 1e-4, name);
      assert.ok(Math.max(...heights) >= 31 / 16 - 1e-4, name);
      const primitives = exported.meshes![tier.mesh!]!.primitives;
      for (const [index, material] of exported.materials!.entries()) {
        const patches = material.extras?.ashfoxPatches;
        if (!patches) continue;
        const part = primitives.find((p) => p.material === index)!;
        const uv = readAccessor(scene, bin, part.attributes.TEXCOORD_0!);
        const vertices = readAccessor(scene, bin, part.indices!);
        const slack = 0.5 / 1024;
        for (const { rect } of patches) {
          // Some near-tier triangle still spans the patch to half a texel, so the painted face survives.
          const spans = (corner: number, axis: number) => {
            const v = [0, 1, 2].map((k) => uv[2 * vertices[corner + k]! + axis]!);
            return (
              Math.min(...v) <= rect[axis]! + slack && Math.max(...v) >= rect[axis + 2]! - slack
            );
          };
          assert.ok(
            vertices.some((_, i) => i % 3 === 0 && spans(i, 0) && spans(i, 1)),
            name,
          );
        }
      }
      for (const time of [0, shut, shut + 0.5]) {
        const active = ambient.channels.filter(({ sampler }) => {
          const { input, output, interpolation } = ambient.samplers[sampler]!;
          assert.equal(interpolation, 'STEP');
          const index = readAccessor(scene, bin, input).filter((t) => t <= time).length - 1;
          return readAccessor(scene, bin, output)[3 * index] === 1;
        });
        assert.equal(active.length, 1);
        for (const { target } of active) {
          const node = exported.nodes[target.node]!;
          assert.equal(node.mesh, undefined);
          assert.equal(node.name?.split('/').at(-1), time === shut ? 'blink' : 'neutral');
        }
      }
      if (name !== 'sentinel') continue;
      const roll = exported.animations?.find((a) =>
        a.extras?.ashfoxActions?.includes('roll'),
      )?.extras;
      assert.deepEqual(roll?.ashfoxTravel?.cycle.translation, [0, 0, -1.5]);
      assert.deepEqual(roll?.ashfoxTravel?.contacts.left_foot, [
        { start: 0, end: 0.2 },
        { start: 0.8, end: 1 },
      ]);
      assert.deepEqual(
        roll?.ashfoxCues?.filter((c) => c.semantic === 'i_frame').map((c) => c.phase),
        [0.2, 0.7],
      );
    }
    for (const [name, action, frame] of [
      ['ranger', 'reload', 30],
      ['breacher', 'insert_shell', 12],
    ] as const) {
      const [actor] = compileActors({
        [name]: loadStdLibsCached().get(`std/asset/folk/shooter/${name}`)!,
      });
      const clip = (await exportModelProductToGlb(actor!)).gltf.animations?.find((a) =>
        a.extras?.ashfoxActions?.includes(action),
      )?.extras;
      const inserts = clip!.ashfoxCues!.filter((c) => c.semantic === 'reload_insert');
      assert.deepEqual(
        inserts.map((c) => Math.round(c.phase * clip!.ashfoxDurationSeconds! * 30)),
        [frame],
      );
    }
    const wave =
      'tail_chain,1.5,35deg,1,false,(tail_base,0,1,1),(tail_mid,0,0.5,1),(tail_tip,0.5,1,1)';
    for (const [source, moving] of [
      ['patch(root,4u,2u,90deg,(0.25,0.75,4u,0))', true],
      ['patch(root,4u,2u,90deg,(0.25,0.75,0,0))', false],
      [`chain_wave(${wave})`, true],
      [`chain_wave(${wave.replace('false', 'true')})`, false],
    ] as const) {
      const motion = `motion slide : rig.QuadrupedRig { purpose=action;duration=1s;fps=24;loop=loop;travel=${source};track head.rotation { key 0s=(0,0,0) linear; key 0.5s=(5deg,0,0) linear; key 1s=(0,0,0) linear;} } motions=[slide=slide];`;
      const [p] = compileActors({
        probe: quadrupedSource('probe', 'quadruped', 'CanineBody', motion),
      });
      const t = Object.values(p!.model.animations)[0]!.travel!;
      assert.equal(t.speed > 0, moving);
      if (source.startsWith('patch'))
        assert.deepEqual(t.cycle.translation, [0, 0, moving ? -0.25 : 0]);
    }
    const footmanRig = footman.gltf.scenes[0]?.extras?.ashfox?.rig;
    assert.equal(footmanRig?.contract, 'BipedRig');
    assertBoneParentedAnchor(footman.gltf, 'cast_point', 'left_hand', 'rig.socket', 'effect');
    assert.ok(!footmanRig.slots.includes('cast_point'));
    const weapon = armorPieceSource('', '', 0)
      .replace('std/model/armor/slots', 'std/model/prop/weapon')
      .replace('model test_piece {', 'model test_piece { import "std/core/hook/combat" as combat;')
      .replace(/meta armor .+/, 'meta weapon : combat.WeaponMeta { hands = 2; }');
    assert.throws(
      () => compileActors({ test_piece: weapon.replaceAll('ArmorPiece', 'GripProp') }),
      /missing-support-target/,
    );
    for (const name of ['Spear', 'Staff', 'Greatsword', 'BowString', 'Rifle']) {
      const [item] = compileActors({
        test_piece: weapon
          .replaceAll('ArmorPieceRig', 'TwoHandRig')
          .replace('ArmorPieceSkeleton', name + 'Skeleton'),
      });
      const exported = await exportModelProductToGlb(item!);
      assertBoneParentedAnchor(exported.gltf, 'support_rail', 'support', 'rig.socket', name);
      assertBoneParentedAnchor(exported.gltf, 'muzzle', 'tip', 'rig.socket', name);
      assert.deepEqual(exported.gltf.scenes[0]!.extras!.ashfox!.rig!.slots, []);
      const mounts = actors.get('bipedskeleton')!.telemetry!.rigSockets!;
      const solve = bindGrip(rig, mounts, 'main_hand', item!.telemetry!.rigSockets!)!;
      const pos = [-6, 6, 0] as const;
      const point = posed.socket({ ...mounts.find((s) => s.id === 'main_hand')!, origin: pos }).pos;
      const target = { pos, linear: [1, 0, 0, 0, 1, 0, 0, 0, 1] as const };
      const grip = {
        apply: solve,
        item: new Map([['support', target]]),
        phase: 0,
        timeline: [],
        occupied: new Set<string>(),
      };
      const result = evaluatePose(rig, { base, aim, grip });
      const hand = result.socket(mounts.find((s) => s.id === 'off_hand')!).pos;
      assert.ok(hand.every((x, i) => Math.abs(x - point[i]!) < 1e-6));
    }
    {
      // A body's own palm seats both sockets and the baked staff on the standard Biped joints.
      const palm = (side: string, x: number) => `bone ${side}_hand { cube palm_${side} {
        grasp = true; at = (${x}u, 9.75u, -1.25u); size = (2u, 2u, 2u); inflate = 0.25u;
        surface = skin.plate; } }`;
      const charts = ['shaft', 'wrap', 'ferrule', 'cradle', 'orb', 'ring']
        .map((id) => `chart ${id} { layout = box; fill = steel; }`)
        .join(' ');
      const body = armorPieceSource('', '', 0)
        .replace(
          /component Shell[\s\S]*(?=settings)/,
          `component Palms {
          requires rig rig: biped.BipedRig; requires surface skin: PieceSurface;
          bind bone left_hand to rig.left_hand; bind bone right_hand to rig.right_hand;
          geometry { ${palm('left', -6.75)} ${palm('right', 4.75)} } }
        surface rod_skin: staff.MageStaffSurface { material = double; texture atlas {
          density = 2; background = steel; background_alpha = 255;
          palette { steel = (#606a78, #8c98a8, #c4d0df); } ${charts} } }`,
        )
        .replace('profile = prop', 'profile = creature')
        .replace('import "std/model/armor/slots" as armor_slots;', '')
        .replace(
          /skeleton = armor_slots[\s\S]*/,
          `skeleton = biped.BipedSkeleton;
          motions = [onehand_idle = m1.onehand_idle];
          use body : Palms { rig = biped.BipedRig; skin = plate_skin; }
          use rod : staff.ChannelStaff { frame = biped.BipedRig; skin = rod_skin; } }`,
        )
        .replace(
          'import "std/model/grain" as grains;',
          `$& import "std/model/rig/biped" as biped;
          import "std/model/weapon/staff" as staff;
          import "std/model/motion/humanoid/onehand_melee" as m1;`,
        );
      const [own] = compileActors({ test_piece: body });
      const { gltf, bytes } = await exportModelProductToGlb(own!);
      const seat = (name: string) =>
        gltf.nodes.find((n) => n.name === name)!.translation!.map((v) => v * 16);
      assert.deepEqual(seat('weapon'), [0.25, -1.25, -0.25]);
      assert.deepEqual(seat('anchor_off_hand'), [-0.25, -1.25, -0.25]);
      const weapon = gltf.nodes.findIndex((n) => n.name === 'weapon');
      // The held joint only rotates, so what crosses its origin at rest does so in every clip.
      const turned = gltf.animations![0]!.channels.filter((c) => c.target.node === weapon);
      assert.deepEqual(
        turned.map((c) => c.target.path),
        ['rotation'],
      );
      const held = (id: string) => loadStdLibsCached().get('std/asset/folk/' + id)!;
      const items = compileActors({
        greatblade: held('melee/greatblade'),
        fishing_rod: held('melee/fishing_rod'),
        long_axe: held('melee/long_axe'),
        maul: held('melee/maul'),
        pickaxe: held('melee/pickaxe'),
        war_spear: held('melee/war_spear'),
        signal_charge: held('shooter/signal_charge'),
      });
      // A grip-centred item also ships on its own: its declared grip replaces the ground check.
      for (const item of items) assert.ok(evaluateAssetQuality(item).passed);
      const [blade] = items;
      const points = (glb: Uint8Array) => {
        const { doc, bin } = parseGlb(glb);
        const tier = doc.nodes.find((n) => n.extras?.ashfoxTier === 0)!;
        return doc.meshes[tier.mesh!]!.primitives.flatMap((_, i) => {
          const p = decodePrimitive(doc, bin, tier, i).positions;
          return Array.from({ length: p.length / 3 }, (_, v) =>
            [0, 1, 2].map((k) => p[3 * v + k]! * 16),
          );
        });
      };
      // Staff shaft and grip run along Z through the right palm middle (5.75, 10.75).
      const rod = points(bytes).filter((p) => p[2]! > 2);
      for (const [axis, mid] of [5.75, 10.75].entries()) {
        const side = rod.map((p) => p[axis]!);
        assert.ok(Math.min(...side) < mid && Math.max(...side) > mid);
      }
      // The guard of a socketed blade rests on the upper face of a 3u fist at the origin.
      const guard = points((await exportModelProductToGlb(blade!)).bytes);
      const quillon = guard.filter((p) => Math.abs(p[0]!) > 3);
      assert.ok(Math.abs(Math.min(...quillon.map((p) => p[1]!)) - 1.5) < 1e-3);
    }
    assert.deepEqual(readGlbAshfoxMeta(footman.bytes).rig, footmanRig);
    await validateGlb(footman.bytes, 'bipedskeleton', {
      ...SELF_CONTAINED_GLB_OPTIONS,
      allowWarnings: false,
    });

    const quad = await exportModelProductToGlb(actors.get('lumber')!);
    for (const [slotId, boneId] of Object.entries(armorJoints('quadruped'))) {
      assertBoneParentedAnchor(quad.gltf, slotId, boneId, 'rig.socket', 'lumber');
    }
    assert.equal(joint(quad.gltf, 'front_left_paw')?.pair, 'front');
    assert.equal(joint(quad.gltf, 'back_right_paw')?.pair, 'back');
    assert.equal(quad.gltf.scenes[0]?.extras?.ashfox?.rig?.contract, 'QuadrupedRig');
    await validateGlb(quad.bytes, 'lumber', {
      ...SELF_CONTAINED_GLB_OPTIONS,
      allowWarnings: false,
    });

    const cfg = makeDirectoryConfig({
      name: 'rig_socket_glb_test',
      packageName: 'models',
      root: 'assets/models',
      entries: [{ name: 'test_piece', path: 'plate_chest.ashfox' }],
    });
    const pieceComp = compileDirectoryWorkspace(
      cfg,
      [
        {
          path: 'assets/models/plate_chest.ashfox',
          source: armorPieceSource('BipedRig', 'armor_chest', 0.5, 'iron_plate'),
        },
      ],
      loadStdLibsCached(),
    );
    assert.ok(pieceComp.ok);
    const pieceProd = pieceComp.products.find((p) => p.kind === 'model')!;
    const bipedPiece = await exportModelProductToGlb(pieceProd);
    assertBoneParentedAnchor(bipedPiece.gltf, 'mount', 'root', 'rig.anchor', 'plate_chest');
    const expectedArmor: ModelArmorMeta = {
      rig: 'BipedRig',
      slot: 'armor_chest',
      clearanceU: 0.5,
      setId: 'iron_plate',
    };
    assert.deepEqual(readGlbAshfoxMeta(bipedPiece.bytes).armor, expectedArmor);
    await validateGlb(bipedPiece.bytes, 'plate_chest', {
      ...SELF_CONTAINED_GLB_OPTIONS,
      allowWarnings: false,
    });

    // GameAssetManifest propagation & closed-contract rejection.
    const models = [
      {
        id: 'footman',
        bytes: footman.bytes,
        hooks: actors.get('bipedskeleton')!.hooks,
      },
      { id: 'plate_chest', bytes: bipedPiece.bytes, hooks: pieceProd.hooks },
      { id: 'fire', bytes: fire, hooks: hearth!.hooks },
    ].map(({ id, bytes, hooks }) => ({
      id,
      files: [
        { path: `models/${id}.glb`, bytes },
        {
          path: `models/${id}.hooks.json`,
          bytes: Buffer.from(JSON.stringify(hooks)),
        },
      ],
    }));
    const catalogAssets: CatalogAsset[] = models.map(({ id, files }) => ({
      id,
      kind: 'model',
      directory: 'models',
      files: files.map(({ path, bytes }) => ({
        path,
        sha256: digest(bytes),
        byteLength: bytes.length,
      })),
      metadata: { clips: [] },
    }));
    const packed = await compileGamePack(
      {
        name: 'armor_game_pack',
        format: 'game_assets',
        directory: 'dist/pack',
        archive: false,
        unitsPerMeter: 16,
        pixelsPerUnit: 16,
        spriteFilter: 'nearest',
        audio: 'wav',
        assets: models.map(({ id }) => ({
          source: id,
          id,
          path: `models/${id}`,
        })),
      },
      catalogAssets,
      models.flatMap(({ files }) => files),
    );
    const manifestJson = JSON.parse(
      Buffer.from(packed.find((f) => f.path.endsWith('manifest.json'))!.bytes).toString('utf8'),
    );
    const manifest = readGameAssetManifest(manifestJson);
    const fixture = manifest.assets.find((a) => a.id === 'fire');
    assert.ok(fixture?.kind === 'model' && fixture.block);
    assert.ok(fixture.states);
    const light = (initial: boolean) => ({ capability: { kind: 'ownership', initial } });
    const metadata = (anchors: unknown[]) =>
      Buffer.from(
        encodeGlbContainer(
          { asset: { version: '2.0' }, extras: { ashfox: { hooks: { anchors } } } },
          new Uint8Array(4),
        ),
      );
    const on = light(true);
    const switchGlb = metadata([on]);
    const end = 20 + switchGlb.readUInt32LE(12);
    const unaligned = Buffer.concat([switchGlb.subarray(0, end), Buffer.from(' ')]);
    unaligned.writeUInt32LE(end - 19, 12);
    for (const [initial, bytes, ready] of [
      [1, Buffer.from(fire), true],
      [0, metadata([light(false)]), true],
      [0, switchGlb, false],
      [1, metadata([on, on]), false],
      [1, switchGlb.subarray(0, end + 4), false],
      [1, switchGlb.subarray(0, end + 8), false],
      [1, unaligned, false],
    ] as const) {
      bytes.writeUInt32LE(bytes.length, 8);
      const files = [{ path: fixture.model, byteLength: bytes.length, sha256: digest(bytes) }];
      const assets = [{ ...fixture, files, states: { ...fixture.states, initial } }];
      let reads = 0;
      const bound = regionalBlocksFromPack(
        { ...manifest, assets, baseUrl: 'https://fixture.invalid/' },
        async () => {
          reads++;
          return new Response(new Uint8Array(bytes));
        },
        new AbortController().signal,
      );
      if (ready) assert.equal((await bound).length, 1);
      else await assert.rejects(bound, /fire/);
      assert.equal(reads, 1);
    }
    const fireRoot = gltf.nodes.find((n) => n.extras?.ashfoxTier === 0)!;
    assert.equal(fireRoot.children!.length, 2);
    assert.deepEqual(
      fixture.block.runs,
      fireRoot.children!.flatMap((i) => {
        const mesh = gltf.nodes[i]!.mesh!;
        return gltf.meshes![mesh]!.primitives.map((p, j) => [
          mesh,
          j,
          0,
          gltf.accessors![p.indices!]!.count,
          0,
        ]);
      }),
    );
    assert.equal(fixture.block.meshes.length, 2);
    const footmanEntry = manifest.assets.find((a) => a.id === 'footman');
    const pieceEntry = manifest.assets.find((a) => a.id === 'plate_chest');
    assert.ok(footmanEntry?.kind === 'model' && pieceEntry?.kind === 'model');
    assert.deepEqual(footmanEntry.rig, footmanRig as ModelRigMeta);
    assert.deepEqual(pieceEntry.armor, expectedArmor);

    const badRig = structuredClone(manifestJson);
    badRig.assets[0].rig = { contract: 'BipedRig', slots: ['armor_head', 'armor_head'] };
    assert.throws(() => readGameAssetManifest(badRig), /duplicates slot 'armor_head'/);
    const badArmor = structuredClone(manifestJson);
    badArmor.assets[1].armor = { rig: 'BipedRig', slot: 'armor_chest', clearanceU: 0, extra: 1 };
    assert.throws(() => readGameAssetManifest(badArmor), /unknown field 'extra'/);

    // Zero bone-name heuristic fallback & conflicting socket fail-closed.
    const doc = {
      asset: { version: '2.0', generator: 'test' },
      scene: 0 as const,
      scenes: [{ nodes: [0] }],
      nodes: [
        { name: 'root', children: [1], extras: { ashfoxId: 'root', ashfoxKind: 'bone' as const } },
        { name: 'head', extras: { ashfoxId: 'head', ashfoxKind: 'bone' as const } },
      ] as GltfNode[],
    } as GltfDocument;
    assert.equal(appendHooksToGltfDocument(doc, undefined, { unitScale: 1 / 16 }), doc);
    const sock = {
      id: 'armor_crest',
      contract: 'ArmorSlot',
      jointId: 'head',
      origin: [0, 4, 0] as const,
    };
    const out = appendHooksToGltfDocument(doc, undefined, {
      unitScale: 1 / 16,
      rigContract: 'BossMultiRig',
      rigSockets: [sock],
    });
    const anchor = out.extras?.ashfox?.hooks?.anchors.find((a) => a.id === 'armor_crest')!;
    assert.throws(
      () =>
        appendHooksToGltfDocument(
          doc,
          { ...emptyHooksDocument('boss'), anchors: [{ ...anchor, schema: 'std.slot' }] },
          { unitScale: 1 / 16, rigContract: 'BossMultiRig', rigSockets: [sock] },
        ),
      /conflicts with declared rig socket/,
    );

    // Bilateral biped IK contact fixtures across all 5 standard skeletons + break-once rejections.
    const contactMotion = `motion stance_walk : biped.BipedRig {
      purpose = stride; duration = 1.0s; fps = 30; loop = loop; rest_relative = true;
      track pelvis.position { key 0s = (0u,-0.4u,0u) smooth; key 0.25s = (0u,0.4u,0u) smooth; key 0.5s = (0u,-0.4u,0u) smooth; key 0.75s = (0u,0.4u,0u) smooth; key 1.0s = (0u,-0.4u,0u) smooth; }
      track left_leg.rotation { key 0s = (12deg,0deg,0deg) smooth; key 0.5s = (-10deg,0deg,0deg) smooth; key 0.75s = (24deg,0deg,0deg) smooth; key 1.0s = (12deg,0deg,0deg) smooth; }
      track left_shin.rotation { key 0s = (-24deg,0deg,0deg) smooth; key 0.5s = (-12deg,0deg,0deg) smooth; key 0.75s = (-48deg,0deg,0deg) smooth; key 1.0s = (-24deg,0deg,0deg) smooth; }
      track right_leg.rotation { key 0s = (-10deg,0deg,0deg) smooth; key 0.25s = (24deg,0deg,0deg) smooth; key 0.5s = (12deg,0deg,0deg) smooth; key 1.0s = (-10deg,0deg,0deg) smooth; }
      track right_shin.rotation { key 0s = (-12deg,0deg,0deg) smooth; key 0.25s = (-48deg,0deg,0deg) smooth; key 0.5s = (-24deg,0deg,0deg) smooth; key 1.0s = (-12deg,0deg,0deg) smooth; }
      ik leg_l { foot_lock = 0s..0.45s; foot_lock = 0.95s..1.0s; }
      ik leg_r { foot_lock = 0.45s..0.95s; }
    } motions = [stance_walk = stance_walk];`;
    const bipedSkels = [
      'BipedSkeleton',
      'GoblinBipedSkeleton',
      'DwarfBipedSkeleton',
      'WarlordBipedSkeleton',
      'TrollBipedSkeleton',
    ];
    for (const skel of bipedSkels) {
      const id = skel.toLowerCase();
      const [prod] = compileActors({ [id]: bipedSource(skel, id, contactMotion) });
      const exported = await exportModelProductToGlb(prod!);
      assert.equal(exported.gltf.scenes[0]?.extras?.ashfox?.rig?.contract, 'BipedRig', skel);
      const stance = exported.gltf.animations?.[0]?.extras?.ashfoxTravel;
      assert.equal(stance?.speed, 0);
      assert.deepEqual(stance?.contacts.right_foot, [{ start: 0.45, end: 0.95 }]);
      for (const [slotId, boneId] of Object.entries(armorJoints('biped'))) {
        assertBoneParentedAnchor(exported.gltf, slotId, boneId, 'rig.socket', skel);
      }
      await validateGlb(exported.bytes, id, {
        ...SELF_CONTAINED_GLB_OPTIONS,
        allowWarnings: false,
      });
    }
    const point = contactMotion.replace('0.45s..0.95s', '0.45s..0.45s');
    const [locked] = compileActors({ point: bipedSource('BipedSkeleton', 'point', point) });
    const pose = Object.values(locked!.model.animations)[0]!;
    assert.ok(
      Object.values(pose.channels).some(
        (c) => c.targetNodeId === 'right_foot' && c.keys.some((k) => k.timeSeconds === 0.45),
      ),
    );
    const { gltf: planted } = await exportModelProductToGlb(locked!);
    const stationary = planted.animations?.[0]?.extras?.ashfoxTravel;
    assert.equal(stationary?.speed, 0);
    assert.deepEqual(stationary?.contacts, {
      left_foot: [
        { start: 0, end: 0.45 },
        { start: 0.95, end: 1 },
      ],
    });
    const breakSrc = (pole: string, ground: string, pelZ: string, lock: string) => `ashfox 1
model b {
  resource R : rig_contract {
    joint root { parent = none; role = root; locomotion = biped; channels = (rotation, scale); }
    joint pelvis { parent = root; role = hips; channels = (position, rotation); }
    joint left_leg { parent = pelvis; role = upper_limb; limb = leg; side = left; channels = rotation; }
    joint left_shin { parent = left_leg; role = lower_limb; limb = leg; side = left; channels = rotation; }
    joint left_foot { parent = left_shin; role = end_limb; limb = leg; side = left; channels = rotation; }
    ik_limb leg_l { chain = (left_leg, left_shin); end_effector = left_foot; pole = ${pole}; ground = ${ground}u; }
  }
  skeleton S : R { bind root { parent_origin = (0,0,0); } bind pelvis { parent_origin = (0,12u,0); } bind left_leg { parent_origin = (-2u,0,0); } bind left_shin { parent_origin = (0,-6u,0); } bind left_foot { parent_origin = (0,-4.5u,0); } }
  resource Surf : surface_contract { chart c { layout = box; coverage = opaque; } material = opaque; }
  surface s : Surf { material = opaque; texture atlas { density = 2; background = bg; background_alpha = 255; palette { bg = #101010; t = (#444444,#777777,#aaaaaa); } chart c { layout = box; fill = t; } } }
  component B { requires rig sk: R; requires surface sf: Surf; bind bone root to sk.root; geometry { bone root { cube c { at = (-1u,0,-1u); size = (2u,2u,2u); surface = sf.c; } } } }
  motion m : R { purpose = action; duration = 1.0s; fps = 30; loop = loop; rest_relative = true; track pelvis.position { key 0s = (0,0,0) linear; key 0.5s = (${pelZ}u,0,0) linear; key 1s = (0,0,0) linear; } ik leg_l { ${lock} } }
  settings { density = 16; forward = north; profile = creature; } skeleton = S; motions = [m = m]; use body : B { sk = R; sf = s; }
}`;
    const custom = breakSrc('(0,0,-1)', '0', '0', 'foot_lock = 0s..0.5s;');
    const shared = 'hitzone core { bone = root; shape = sphere; multiplier = 2; }';
    const rigZone = (text: string) => custom.replace('rig_contract {', 'rig_contract {' + text);
    const build = (b: string) => compileActors({ b })[0]!;
    // Removing the cover exposes the plate front. Raising the plate hides its top under the rim.
    for (const [y, near, far] of [
      [7, 154, 52],
      [8, 152, 60],
      [40, 0, 0],
    ] as const) {
      const boxes = [
        [-19, 5, -16, 38, 12, 32],
        [-22, 17, -18, 44, 6, 36],
        [-17, 0, -12, 10, 5, 24],
        [7, 0, -12, 10, 5, 24],
        [-10, 23, -5, 20, 7, 12],
        [-16, y, -18, 32, 9, 2],
        [-16, y, -19, 32, 9, 1],
      ];
      const cubes = boxes.map(
        ([x, h, z, w, d, l], i) =>
          `cube p${i} { at=(${y === 40 ? i * 60 : x}u,${h}u,${z}u); size=(${w}u,${d}u,${l}u); surface=sf.p${i}; }`,
      );
      let source = custom
        .replace('locomotion = biped;', '')
        .replace('profile = creature;', 'profile = creature; budget_profile = rigged_medium;')
        .replace(/cube c {[^}]+}/, cubes.join(' '));
      for (const i of boxes.keys()) {
        const joint = `joint j${i} {parent=root;role=digit;channels=rotation;}`;
        const stud = `bone j${i} {cube stud {at=(${i * 4 - 13}u,23u,-13u);size=(2u,2u,2u);surface=sf.c;}}`;
        source = source
          .replace('rig_contract {', 'rig_contract {' + joint)
          .replace('bind root {', `bind j${i} {parent_origin=(0,0,0);} bind root {`)
          .replace('geometry {', `bind bone j${i} to sk.j${i}; geometry { ${stud}`)
          .replace(/chart c {([^}]+)}/g, `$& chart p${i} {$1}`);
      }
      const product = build(source);
      const emit = async () => (await exportProductGlb(product)).bytes;
      if (!far) {
        await assert.rejects(emit, /"b".*LOD2.*72.*rigged_medium.*60/);
        continue;
      }
      const bytes = await emit();
      assert.deepEqual(await emit(), bytes);
      const { doc, bin } = parseGlb(bytes);
      for (const [tier, expected] of [
        [0, near],
        [2, far],
      ]) {
        const node = doc.nodes.find((n) => n.extras?.ashfoxTier === tier)!;
        let triangles = 0;
        for (const i of doc.meshes[node.mesh!]!.primitives.keys())
          triangles += decodePrimitive(doc, bin, node, i).indices.length / 3;
        assert.equal(triangles, expected);
      }
    }
    const [lamp] = compileActors({
      cross_lamp: loadStdLibsCached().get('std/asset/street/cross_lamp')!,
    });
    const { doc: lampDoc, bin } = parseGlb((await exportProductGlb(lamp!)).bytes);
    const post = lampDoc.nodes.find((n) => n.extras?.ashfoxTier === 2)!;
    const { positions, indices } = decodePrimitive(lampDoc, bin, post, 0);
    assert.ok(indices.length <= 60 * 3);
    const heights = Array.from(indices, (id) => positions[3 * id + 1]!);
    assert.ok(
      heights.some((_, i) => {
        const tri = heights.slice(i, i + 3);
        return i % 3 === 0 && Math.min(...tri) < 1 && Math.max(...tri) > 2.5;
      }),
    );
    for (const gap of [2, 0, 4])
      for (const reverse of [false, true]) {
        const pieces = [
          ['left_leg', -8, 0, 6, gap === 4 ? 10 : 12],
          ['right_leg', 2, 0, 6, gap === 4 ? 10 : 12],
          ['pelvis', -8, 12, 16, 12],
          ['pelvis', -12, 13, 4, 10],
          ['pelvis', 8, 13, 4, 10],
          ['head', -5, 24 + gap, 10, 10],
        ] as const;
        const bones = ['left_leg', 'right_leg', 'pelvis', 'head'];
        const geometry = bones.map(
          (b) =>
            `bone ${b} { ${pieces
              .map(([joint, x, y, w, h], i) =>
                joint === b
                  ? `cube p${i} { at = (${x}u,${y}u,0); size = (${w}u,${h}u,16u); surface = sf.c${i}; }`
                  : '',
              )
              .join(' ')} }`,
        );
        const actor = custom
          .replace(/chart c {[^}]+}/g, (chart) =>
            pieces.map((_, i) => chart.replace('chart c', 'chart c' + i)).join(' '),
          )
          .replace(
            'ik_limb',
            `joint right_leg { parent = pelvis; role = upper_limb; limb = leg; side = right; channels = rotation; }
        joint head { parent = pelvis; role = head; channels = rotation; } ik_limb`,
          )
          .replace(
            'bind left_leg',
            'bind right_leg { parent_origin = (0,0,0); } bind head { parent_origin = (0,0,0); } bind left_leg',
          )
          .replace(
            /bind bone root.*\n/,
            bones.map((b) => `bind bone ${b} to sk.${b};`).join(' ') +
              ` geometry { ${(reverse ? geometry.reverse() : geometry).join(' ')} } }\n`,
          );
        const { bytes } = await exportProductGlb(build(actor), {
          exportOptions: { includeLods: true },
        });
        const { doc, bin } = parseGlb(bytes);
        if (gap === 4) {
          assert.ok(doc.nodes.every((n) => n.extras?.ashfoxTier === undefined));
          continue;
        }
        const far = doc.nodes.find((n) => n.extras?.ashfoxTier === 2)!;
        const { positions, indices } = decodePrimitive(doc, bin, far, 0);
        assert.ok(indices.length / 3 <= Math.min(60, 72 * 0.55));
        const ys = Array.from(indices, (i) => Math.round(positions[3 * i + 1]! * 16));
        assert.equal(Math.max(...ys), 34 + gap);
        assert.equal(Math.min(...ys), 0);
        const supports = new Set<number>();
        let crown = false;
        for (let i = 0; i < ys.length; i += 3) {
          const tri = ys.slice(i, i + 3);
          const xs = Array.from(indices.slice(i, i + 3), (k) => Math.round(positions[3 * k]! * 16));
          assert.ok(!gap || Math.max(...tri) <= 24 || Math.min(...tri) >= 24 + gap);
          if (Math.max(...tri) === 0)
            for (const x of [-5, 5])
              if (Math.min(...xs) < x && Math.max(...xs) > x) supports.add(x);
          if (Math.min(...tri) === 34 + gap && Math.min(...xs) < 0 && Math.max(...xs) > 0)
            crown = true;
        }
        assert.ok(crown && supports.size === 2);
      }
    const hip = 'hitzone hip { bone = pelvis; }';
    const modelZone = (text: string) => custom.replace('settings', text + 'settings');
    const contact =
      'volume pad : std.hitbox { bone = pelvis; from = (-2u,0u,-2u); to = (2u,2u,2u); damage_mult = 0.75; } ';
    const region = build(modelZone(contact));
    const hit = region.hooks!.colliders!.hitzones![0]!;
    assert.deepEqual(hit.size, [0.25, 0.125, 0.25]);
    assert.equal(hit.multiplier, 0.75);
    const { bytes } = await exportModelProductToGlb(region);
    const sample = sampler.readPoseRig(bytes, [hit]).sample([]);
    assert.ok(sampler.poseHit(sample, instance, [4, 3.4375, 0]));
    const bone = 'tip';
    const hitRig = { nodes: [hit.bone, bone].map((id) => ({ extras: { ashfox: { id } } })) };
    const body = { ...hit, id: 'body', localCenter: [0, 0, 0] as const };
    for (const shape of ['box', 'sphere', 'capsule'] as const) {
      const target = (radius: number) => {
        const w = 2 * radius;
        const dimensions =
          shape === 'box' ? { size: [w, w, w] as const } : { radius, height: 4 * radius };
        const tip = { ...body, id: shape, bone, shape, ...dimensions, multiplier: 2 };
        return sampler.readPoseRig(new Uint8Array(), [tip, body], hitRig).sample([]);
      };
      const small = target(0.001);
      const identity = Array.from(small.world.slice(0, 16));
      assert.equal(sampler.poseHit(small, identity, [0.003, 0, 0])?.id, 'body');
      assert.equal(sampler.poseHit(target(2e19), identity, [3e19, 0, 0]), undefined);
      assert.equal(sampler.poseHit(small, instance, [4.006, 1, 0])?.id, 'body');
      assert.equal(sampler.poseHit(small, instance, [4, 1, 0])?.id, shape);
      const rotated = [0, 2, 0, 0, -1, 0, 0, 0, 0, 0, 3, 0, 0, 0, 0, 1];
      assert.equal(sampler.poseHit(small, rotated, [0, 0.002, 0])?.id, shape);
      assert.equal(sampler.poseHit(small, rotated, [0, -0.00204, 0])?.id, 'body');
      for (const [x, s, pose = small] of [
        [10000, 1],
        [0, 0.3],
        [10000, 0.3],
        [2346, 1],
        [2346, 0.3],
        [9234, 0.3, target(0.005)],
      ] as const) {
        const world = [s, 0, 0, 0, 0, s, 0, 0, 0, 0, s, 0, x, 0, 0, 1];
        const center = sampler.hitzonesAt(pose, world)[0]!.transform.slice(12, 15);
        assert.equal(sampler.poseHit(pose, world, center)?.id, shape);
        assert.equal(sampler.poseHit(pose, world, [x + 0.01, 0, 0])?.id, 'body');
        assert.equal(sampler.poseHit(pose, world, center, undefined, body.bone)?.id, 'body');
        assert.equal(sampler.poseHit(pose, world, center, shape, body.bone)?.id, shape);
      }
    }
    const inherited = build(rigZone(shared + hip));
    const local = build(modelZone(shared));
    const plain = build(custom);
    const withCollision = (body: string) =>
      build(rigZone(shared + hip).replace('surface = sf.c;', 'surface = sf.c; ' + body));
    const exclude = 'collision { mode = exclude; }';
    const excluded = withCollision(exclude);
    assert.deepEqual(excluded.hooks!.colliders, {
      ...plain.hooks!.colliders,
      colliders: [],
    });
    const box = 'box { from = (0u,0u,0u); to = (1u,2u,1u); }';
    const proxy = 'collision { mode = proxy; ' + box + ' }';
    const visual = await exportModelProductToGlb(excluded);
    assert.deepEqual(visual.bytes, (await exportModelProductToGlb(plain)).bytes);
    assert.throws(
      () => build(modelZone(shared).replace('surface = sf.c;', 'surface = sf.c; ' + exclude)),
      /asset\.empty-hitzone-bone/,
    );
    const gear = `cube pad { at = (4u,0,0); size = (2u,2u,2u); mirror_x = pair; surface = sf.c; ${exclude} }`;
    const padded = build(rigZone(shared).replace('cube c', gear + ' cube c'));
    assert.deepEqual(padded.hooks!.colliders!.hitzones, inherited.hooks!.colliders!.hitzones);
    assert.deepEqual(
      withCollision(proxy).hooks!.colliders!.hitzones,
      inherited.hooks!.colliders!.hitzones,
    );
    const rotated = withCollision('rotate = (0deg,45deg,0deg); ' + proxy);
    assert.equal(rotated.hooks!.colliders!.colliders[0]!.shape, 'convex');
    assert.deepEqual(withCollision(proxy).hooks!.colliders!.colliders, [
      {
        shape: 'box',
        bone: 'root',
        min: [-1 / 16, 0, -1 / 16],
        max: [0, 2 / 16, 0],
      },
    ]);
    for (const bad of [
      proxy + proxy,
      proxy.replace('proxy', 'exclude'),
      proxy.replace(box, ''),
      proxy.replace('1u', '-1u'),
      proxy.replace('1u', '1b'),
      proxy.replace('1u', '0u'),
    ])
      assert.throws(() => withCollision(bad), /collision|coordinate/);
    const { hitzones, ...physical } = inherited.hooks!.colliders!;
    assert.equal(hitzones![0]!.multiplier, 2);
    assert.deepEqual(physical, plain.hooks!.colliders);
    assert.deepEqual(
      (await exportProductGlb(inherited)).bytes,
      (await exportProductGlb(plain)).bytes,
    );
    assert.deepEqual(inherited.hooks, local.hooks);
    assert.deepEqual(
      (await exportModelProductToGlb(inherited)).bytes,
      (await exportModelProductToGlb(local)).bytes,
    );
    const own = 'hitzone head { bone = head; } hitzone palm { bone = left_hand; }';
    const [guard] = compileActors({ guard: bipedSource('BipedSkeleton', 'guard', own) });
    const changed = guard!.hooks!.colliders!.hitzones!;
    assert.equal(changed.at(-1)!.id, 'palm');
    assert.equal(changed.find((z) => z.id === 'head')!.tag, 'head');
    for (const id of ['bipedskeleton', 'goblinbipedskeleton']) {
      const sibling = actors.get(id)!.hooks!.colliders!.hitzones!;
      assert.equal(sibling.find((z) => z.id === 'head')!.tag, 'weakpoint');
      assert.equal(sibling.length + 1, changed.length);
    }
    for (const [label, src, codeRe] of [
      ['unbound', modelZone(contact.replace('bone = pelvis;', '')), /hooks\.invalid-capability/],
      ['ambiguous', modelZone(contact + contact), /hooks\.duplicate-id/],
      ['repeat', rigZone(shared + shared), /asset\.duplicate-hitzone/],
      ['missing', rigZone(shared.replace('root', 'absent')), /asset\.invalid-hitzone-bone/],
      ['duplicate', modelZone(shared + shared), /asset\.duplicate-hitzone/],
      ['empty', modelZone(hip), /asset\.empty-hitzone-bone/],
      ['pole', breakSrc('(0,0,0)', '0', '0', 'foot_lock = 0s..0.5s;'), /asset\.invalid-ik-pole/],
      [
        'reach',
        breakSrc('(0,0,-1)', '0', '20', 'foot_lock = 0s..0.8s;'),
        /asset\.ik-unreachable.*left.*sample=.*residual=/,
      ],
      [
        'lock',
        breakSrc('(0,0,-1)', '0', '0', 'foot_lock = 0.6s..0.2s;'),
        /asset\.invalid-motion-key/,
      ],
      [
        'sole',
        breakSrc('(0,0,-1)', '5', '0', 'foot_lock = 0s..0.5s;'),
        /asset\.invalid-ik-sole.*left.*residual=/,
      ],
    ] as const) {
      const res = compileDirectoryWorkspace(
        makeDirectoryConfig({
          name: `brk_${label}`,
          packageName: 'p',
          root: 'assets/models',
          entries: [{ name: 'b', path: 'b.ashfox' }],
        }),
        [{ path: 'assets/models/b.ashfox', source: src }],
        loadStdLibsCached(),
      );
      assert.ok(
        !res.ok && res.diagnostics.some((d) => codeRe.test(`${d.code}:${d.message}`)),
        label,
      );
    }
  })(),
);
