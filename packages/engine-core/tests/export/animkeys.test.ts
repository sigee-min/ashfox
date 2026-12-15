import assert from 'node:assert/strict';

import { readExportAdapterInput, sampleComposedQuaternionChannel } from '../../src';
import type { AnimationClip, TransformChannel } from '../../src';
import type { Quat } from '../../src/animation/contract';
import {
  mirrorQuatAcrossX,
  mulQuat,
  quatAngleDeg,
  quatFromAxisAngle,
} from '../../src/animation/quat';
import { parseGlbContainer } from '../../src';
import { adaptProjectForExport } from '../../src/export/adapter';
import { ProjectExportError } from '../../src/export/contract';
import { compileProjectBundleResolved } from '../../src/export/pipeline/compile';
import { validateExportTarget } from '../../src/export/pipeline/validate';
import { canonicalTextureBytes } from '../../src/export/texture';
import { compileMinecraftAnimationChannel } from '../../src/export/minecraft/channel';
import { exportProject } from './fixture';

// One rotation-key authority (#R2-5..#R2-10): every target reads the same keys.
const SOURCE = `ashfox 1
model wolf {
  resource Rig : rig_contract {
    handedness = right;
    joint root { parent = none; role = root; channels = (position, rotation); }
    joint rotor { parent = root; role = prop; channels = rotation; }
    joint arm { parent = root; role=upper_limb;limb=arm;side=none; channels = rotation; }
    joint wheel { parent = root; role = prop; channels = rotation; }
  }
  skeleton Skel : Rig {
    bind root { parent_origin = (0u, 0u, 0u); }
    bind rotor { parent_origin = (0u, 8u, 0u); }
    bind arm { parent_origin = (2u, 4u, 0u); }
    bind wheel { parent_origin = (0u, 2u, 0u); }
  }
  resource Skin : surface_contract { chart body { layout = box; coverage = opaque; } material = opaque; }
  surface skin : Skin {
    material = opaque;
    texture atlas {
      atlas = (32px, 32px); density = 1; background = metal; background_alpha = 255;
      palette { metal = (#505660, #707884, #909aa8); }
      chart body { layout = box; fill = metal; grain = none; }
    }
  }
  component Body {
    requires rig r : Rig; requires surface s : Skin;
    bind bone root to r.root; bind bone rotor to r.rotor;
    bind bone arm to r.arm; bind bone wheel to r.wheel;
    geometry {
      bone root {
        cube hub { origin = (-1u, 0u, -1u); size = (2u, 2u, 2u); surface = s.body; }
        bone rotor { cube blade { origin = (-1u, 8u, -1u); size = (2u, 2u, 2u); surface = s.body; } }
        bone arm { cube hand { origin = (1u, 4u, -1u); size = (2u, 2u, 2u); surface = s.body; } }
        bone wheel { cube rim { origin = (-1u, 2u, -1u); size = (2u, 2u, 2u); surface = s.body; } }
      }
    }
  }
  motion spin : Rig {
    duration = 1.0s; fps = 20; loop = loop; rest_relative = true;
    track rotor.rotation { key 0.0s = (0deg, 0deg, 0deg) linear; key 0.5s = (0deg, 360deg, 0deg) linear; key 1.0s = (0deg, 720deg, 0deg) linear; }
  }
  motion spin_moving : Rig {
    duration = 1.0s; fps = 20; loop = loop; rest_relative = true;
    track rotor.rotation { key 0.0s = (0deg, 0deg, 0deg) linear; key 0.5s = (0deg, 360deg, 0deg) linear; key 1.0s = (0deg, 720deg, 0deg) linear; }
    track root.position { key 0.0s = (0u, 0u, 0u) linear; key 1.0s = (0u, 1u, 0u) linear; }
  }
  motion yaw : Rig {
    duration = 1.0s; fps = 20; loop = once; rest_relative = true;
    track arm.rotation { key 0.0s = (0deg, 0deg, 0deg) linear; key 1.0s = (0deg, 120deg, 0deg) linear; }
  }
  motion tilt : Rig {
    duration = 1.0s; fps = 20; loop = once; rest_relative = true;
    track arm.rotation { key 0.0s = (0deg, 0deg, 0deg) linear; key 1.0s = (70deg, 80deg, 30deg) linear; }
  }
  motion delayed : Rig {
    duration = 1.0s; fps = 20; loop = once; rest_relative = true;
    track arm.rotation { key 0.5s = (0deg, 90deg, 0deg) linear; key 1.0s = (30deg, 90deg, 0deg) linear; }
  }
  motion snap : Rig {
    duration = 1.0s; fps = 20; loop = once; rest_relative = true;
    track wheel.rotation { key 0.0s = (0deg, 0deg, 0deg) step; key 0.4s = (45deg, 0deg, 0deg) step; key 0.8s = (90deg, 0deg, 0deg) step; }
  }
  motion mixed : Rig {
    duration = 1.0s; fps = 20; loop = once; rest_relative = true;
    track wheel.rotation { key 0.0s = (0deg, 0deg, 0deg) step; key 0.4s = (45deg, 0deg, 0deg) linear; key 1.0s = (0deg, 0deg, 0deg) linear; }
  }
  motion combo : Rig {
    duration = 1.0s; fps = 20; loop = once; rest_relative = true;
    track arm.rotation { key 0.0s = (0deg, 0deg, 0deg) linear; key 1.0s = (0deg, 180deg, 0deg) linear; }
    track wheel.rotation { key 0.0s = (0deg, 0deg, 0deg) step; key 0.4s = (45deg, 0deg, 0deg) step; key 0.8s = (90deg, 0deg, 0deg) step; }
  }
  motion stepbig : Rig {
    duration = 1.0s; fps = 20; loop = once; rest_relative = true;
    track wheel.rotation { key 0.0s = (0deg, 0deg, 0deg) step; key 0.5s = (150deg, 0deg, 0deg) step; }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = Skel;
  motions = [spin, spin_moving, yaw, tilt, delayed, snap, mixed, combo, stepbig];
  use Body { r = Rig; s = skin; }
}
`;

const project = exportProject(SOURCE, 'anim-keys');
const clips = new Map(
  Object.values(project.document.animations).map((clip) => [clip.name, clip] as const),
);
const clip = (name: string): AnimationClip => {
  const found = clips.get(name);
  assert.ok(found, `missing clip ${name}`);
  return found;
};
const rotation = (name: string, bone: string): TransformChannel => {
  const node = Object.values(project.document.scene.nodes).find((entry) => entry.name === bone);
  const channel = Object.values(clip(name).channels).find(
    (entry) => entry.property === 'rotation' && entry.targetNodeId === node?.id,
  );
  assert.ok(channel, `missing ${name} ${bone}.rotation`);
  return channel;
};
const canonicalAt = (channel: TransformChannel, time: number): Quat => {
  const sampled = sampleComposedQuaternionChannel(channel, time, [0, 0, 0]);
  assert.ok(sampled);
  return sampled;
};
const TIMES = Array.from({ length: 41 }, (_, index) => index / 40);

// #R2-9 / #836: uniform clips keep one interpolation mode; mixed clips preserve STEP+linear.
for (const entry of clips.values()) {
  for (const channel of Object.values(entry.channels)) {
    const modes = new Set(channel.keys.map((key) => key.interpolation));
    if (entry.name === 'mixed') {
      assert.deepEqual(
        [...modes].sort(),
        ['linear', 'step'],
        'mixed clip must preserve both step and linear segments',
      );
    } else {
      assert.equal(modes.size, 1, `${entry.name}/${channel.id} must lower to one interpolation`);
    }
  }
}
const mixedWheel = rotation('mixed', 'wheel');
assert.ok(
  quatAngleDeg(canonicalAt(mixedWheel, 0.39), quatFromAxisAngle([1, 0, 0], 0)) < 1e-4,
  'mixed clip must hold 0deg before the 0.4s STEP jump',
);
assert.ok(
  quatAngleDeg(canonicalAt(mixedWheel, 0.4), quatFromAxisAngle([1, 0, 0], (45 * Math.PI) / 180)) <
    1e-4,
  'mixed clip must jump to 45deg at 0.4s',
);
assert.ok(
  quatAngleDeg(canonicalAt(mixedWheel, 0.7), quatFromAxisAngle([1, 0, 0], (22.5 * Math.PI) / 180)) <
    0.1,
  'mixed clip must linearly interpolate from 45deg to 0deg after 0.4s',
);

// #R2-6: an unrelated position track no longer changes rotation semantics.
for (const time of TIMES) {
  const alone = canonicalAt(rotation('spin', 'rotor'), time);
  const moving = canonicalAt(rotation('spin_moving', 'rotor'), time);
  assert.ok(quatAngleDeg(alone, moving) < 0.01, `spin parity at ${time}s`);
}
const quarter = canonicalAt(rotation('spin', 'rotor'), 0.25);
assert.ok(
  quatAngleDeg(quarter, quatFromAxisAngle([0, 1, 0], Math.PI)) < 0.5,
  'a rotation-only 0/360/720 spin must turn (half a turn at 0.25s)',
);

// #R2-7: before its first key a track holds the first key on every path.
const delayed = rotation('delayed', 'arm');
assert.ok(
  quatAngleDeg(canonicalAt(delayed, 0.2), canonicalAt(delayed, 0.5)) < 1e-6,
  'the preview/glTF sampler holds the first key',
);

// Bedrock reference playback: hold first `pre`, blend post_i -> pre_{i+1}, then hold.
type McKey = readonly number[] | { pre?: readonly number[]; post?: readonly number[] };
type McChannel = readonly number[] | Record<string, McKey>;
const DEG = Math.PI / 180;
const targetToCanonical = (target: readonly number[]): Quat =>
  mirrorQuatAcrossX(
    mulQuat(
      quatFromAxisAngle([0, 0, 1], target[2]! * DEG),
      mulQuat(
        quatFromAxisAngle([0, 1, 0], target[1]! * DEG),
        quatFromAxisAngle([1, 0, 0], target[0]! * DEG),
      ),
    ),
  );
const side = (key: McKey, which: 'pre' | 'post'): readonly number[] =>
  Array.isArray(key) ? key : ((key as { pre?: number[]; post?: number[] })[which] ?? []);
const playBedrock = (channel: McChannel, time: number): readonly number[] => {
  if (Array.isArray(channel)) return channel;
  const entries = Object.entries(channel as Record<string, McKey>)
    .map(([stamp, key]) => [Number(stamp), key] as const)
    .sort((left, right) => left[0] - right[0]);
  if (time <= entries[0]![0]) return side(entries[0]![1], 'pre');
  for (let index = 0; index < entries.length - 1; index += 1) {
    const [start, startKey] = entries[index]!;
    const [end, endKey] = entries[index + 1]!;
    if (time < end) {
      const from = side(startKey, 'post');
      const to = side(endKey, 'pre');
      const u = (time - start) / (end - start);
      return from.map((value, axis) => value + (to[axis]! - value) * u);
    }
  }
  return side(entries[entries.length - 1]![1], 'post');
};

// #R2-8: a step segment ends with pre = held value, post = new value.
const rounded = (value: unknown): unknown =>
  JSON.parse(
    JSON.stringify(value, (_, entry: unknown) =>
      typeof entry === 'number' ? Number(entry.toFixed(6)) : entry,
    ),
  );
for (const name of ['combo', 'stepbig']) {
  const wheel = rotation(name, 'wheel');
  assert.ok(
    wheel.keys.every((key) => key.interpolation === 'step'),
    `${name} wheel stays STEP`,
  );
}

// #R2-10 unit: a 0->120 yaw does not flip into an X/Z tumble.
const yawChannel = rounded(
  compileMinecraftAnimationChannel(
    {
      id: 'yaw',
      targetNodeId: 'arm',
      property: 'rotation',
      keys: [
        { id: 'a', timeSeconds: 0, value: [0, 0, 0], interpolation: 'linear' },
        { id: 'b', timeSeconds: 1, value: [0, 120, 0], interpolation: 'linear' },
      ],
    },
    { formatVersion: '1.8.0', dialect: 'geckolib5' },
  ),
);
assert.deepEqual(yawChannel, { '0': [0, 0, 0], '1': [0, -120, 0] });

// #R2-5/#R2-10: numeric rotation keys have one converter; numeric+Molang
// channels and segments the target Euler blend cannot follow are reported.
const yaw = clip('yaw');
const validateBedrockRotation = (channel: TransformChannel) => {
  const rotationClip = { ...yaw, durationSeconds: 2, channels: { [channel.id]: channel } };
  const document = { ...project.document, animations: { [yaw.id]: rotationClip } };
  const adapted = adaptProjectForExport(document, {
    target: 'bedrock',
    namespace: 'ashfox',
    modelPath: 'entity/wolf',
  });
  return validateExportTarget(adapted, {
    profileId: 'minecraft.bedrock',
    errorMessage: 'Bedrock rotation validation failed.',
  });
};
const expectBedrockRotationFinding = (channel: TransformChannel, path: string, message: string) => {
  assert.throws(
    () => validateBedrockRotation(channel),
    (error: unknown) => {
      assert.ok(error instanceof ProjectExportError);
      assert.deepEqual(error.findings, [
        { code: 'format.unsupported_data', severity: 'error', path, message, clipIds: [yaw.id] },
      ]);
      return true;
    },
  );
};
const molang = { kind: 'molang', source: 'q.anim_time * 90' } as const;
const mixedValues: TransformChannel = {
  id: 'mix',
  targetNodeId: rotation('yaw', 'arm').targetNodeId,
  property: 'rotation',
  keys: [
    { id: 'a', timeSeconds: 0, value: [0, 0, 0], interpolation: 'linear' },
    { id: 'b', timeSeconds: 1, value: [0, 120, 0], interpolation: 'linear' },
    { id: 'c', timeSeconds: 2, value: [0, molang, 0], interpolation: 'linear' },
  ],
};
const mixedChannelPath = `animations.${yaw.id}.channels.${mixedValues.id}`;
expectBedrockRotationFinding(
  mixedValues,
  mixedChannelPath,
  'Minecraft rotation channels must be all numeric or all Molang; split the channel.',
);
assert.throws(() =>
  compileMinecraftAnimationChannel(mixedValues, { formatVersion: '1.8.0', dialect: 'bedrock' }),
);
assert.equal(
  validateBedrockRotation({ ...mixedValues, keys: mixedValues.keys.slice(2) }).animationCapabilities
    .exportable,
  true,
);
const tooFast: TransformChannel = {
  ...mixedValues,
  keys: [
    { id: 'a', timeSeconds: 0, value: [0, 0, 0], interpolation: 'linear' },
    { id: 'b', timeSeconds: 0.001, value: [70, 80, 30], interpolation: 'linear' },
  ],
};
expectBedrockRotationFinding(
  tooFast,
  `${mixedChannelPath}.keys.b`,
  'Minecraft Euler keys cannot follow this rotation segment within 0.5 degrees; add keys.',
);

// GeckoLib and GLB read the same converted keys.
const pendingBundles = (async () => {
  const textures = new Map(
    Object.values(project.document.textures).map((t) => [
      t.source.key,
      { bytes: canonicalTextureBytes(project.document, t), contentType: t.source.contentType },
    ]),
  );
  const resolveBlob = async (blob: { key: string }) => textures.get(blob.key) ?? null;
  const gltfBundle = await compileProjectBundleResolved(
    project,
    readExportAdapterInput({ target: 'glb', modelPath: 'wolf' }),
    { resolveBlob },
  );
  assert.ok(gltfBundle.files.length > 0, 'mixed step/linear static tracks export to GLB');
  const glbFile = gltfBundle.files.find(
    (file) => file.kind === 'binary' && file.path.endsWith('.glb'),
  );
  assert.ok(glbFile?.kind === 'binary');
  const gltfAnimations =
    parseGlbContainer<{ animations: { name: string; samplers: { interpolation: string }[] }[] }>(
      glbFile.data,
    )!.gltf.animations ?? [];
  for (const name of ['combo', 'stepbig']) {
    const animation = gltfAnimations.find((entry) => entry.name === name);
    assert.ok(
      animation?.samplers.some((sampler) => sampler.interpolation === 'STEP'),
      `${name} glTF keeps STEP`,
    );
  }
  const bedrockBundle = await compileProjectBundleResolved(
    project,
    readExportAdapterInput({ target: 'bedrock', namespace: 'ashfox', modelPath: 'entity/wolf' }),
    { resolveBlob },
  );
  const animationFile = bedrockBundle.files.find(
    (file) => file.kind === 'json' && /animation/u.test(file.path),
  );
  assert.ok(
    animationFile?.kind === 'json',
    'Bedrock animation JSON (STEP keys no longer rejected)',
  );
  const animationData: unknown = JSON.parse(animationFile.text);
  const animations = (
    animationData as {
      animations: Record<string, { bones?: Record<string, { rotation?: McChannel }> }>;
    }
  ).animations;
  const bedrockRotation = (name: string, bone: string): McChannel => {
    const entry = Object.entries(animations).find(([id]) => id.endsWith(`.${name}`));
    const channel = entry?.[1].bones?.[bone]?.rotation;
    assert.ok(channel, `missing Bedrock ${name} ${bone}.rotation`);
    return channel;
  };
  const parity = (name: string, bone: string, tolerance: number): void => {
    const source = rotation(name, bone);
    const emitted = bedrockRotation(name, bone);
    for (const time of TIMES) {
      const error = quatAngleDeg(
        canonicalAt(source, time),
        targetToCanonical(playBedrock(emitted, time)),
      );
      assert.ok(
        error < tolerance,
        `${name} Bedrock playback diverges ${error.toFixed(3)}deg at ${time}s`,
      );
    }
  };
  parity('spin', 'rotor', 0.6);
  parity('yaw', 'arm', 0.6);
  parity('tilt', 'arm', 0.6);
  parity('delayed', 'arm', 0.6);
  parity('snap', 'wheel', 0.01);
  parity('mixed', 'wheel', 0.2);
  const spinYaw = Object.values(bedrockRotation('spin', 'rotor') as Record<string, McKey>).map(
    (key) => side(key, 'post')[1]!,
  );
  spinYaw
    .slice(1)
    .forEach((value, index) =>
      assert.ok(value < spinYaw[index]!, 'Bedrock rotor yaw must change monotonically'),
    );
  assert.ok(Math.abs(spinYaw[spinYaw.length - 1]! + 720) < 1e-6, 'two full turns survive');
  const snap = rounded(bedrockRotation('snap', 'wheel')) as Record<string, McKey>;
  assert.deepEqual(snap['0.4'], { pre: [0, 0, 0], post: [45, 0, 0] });
  assert.deepEqual(snap['0.8'], { pre: [45, 0, 0], post: [90, 0, 0] });
  assert.deepEqual(
    rounded(bedrockRotation('combo', 'wheel')),
    rounded(bedrockRotation('snap', 'wheel')),
  );
  assert.deepEqual(rounded(bedrockRotation('stepbig', 'wheel')), {
    '0': [0, 0, 0],
    '0.5': { pre: [0, 0, 0], post: [150, 0, 0] },
  });
  const geckoBundle = await compileProjectBundleResolved(
    project,
    readExportAdapterInput({ target: 'geckolib5', namespace: 'ashfox', modelPath: 'entity/wolf' }),
    { resolveBlob },
  );
  assert.ok(geckoBundle.files.some((file) => file.kind === 'json' && /animation/u.test(file.path)));
})();
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (Array.isArray(bucket)) bucket.push(pendingBundles);
