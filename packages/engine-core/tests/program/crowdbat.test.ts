import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  adaptProjectForExport,
  bakeModelCrowdBat,
  compileDirectoryWorkspace,
  encodeCanonicalPng,
  exportProductionProjectResolved,
  float16ToFloat32,
  float32ToFloat16,
  openAssetProject,
  rasterizeTexture,
  sha256ByteDigest,
  virtualLibrarySpecifierFromPath,
  type CompiledGltfSkinSource,
  type ProjectDocument,
} from '../../src';
import { validateExportTarget } from '../../src/export/pipeline/validate';
import { buildGltf } from '../../src/export/targets/gltf/exporter';
import {
  identityMat4,
  invertAffineMat4,
  multiplyMat4,
  trsMat4,
  type Mat4,
} from '../../src/export/targets/gltf/mesh/transform';
import { buildRestMaps, computeWorldMatrices } from '../../src/export/targets/gltf/scene';
import { sampleComposedNumericTransformChannel } from '../../src/animation/numericChannel';
import { alignQuatHemisphere, mulQuat, slerpQuat } from '../../src/animation/quat';
import { canonicalQuaternionFromEuler } from '../../src/model/transform';
import { effectivelyVisibleSceneNodeIds } from '../../src/sceneVisibility';
import { compareText } from '@ashfox/internal-contracts';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const STD_DIR = path.join(REPO_ROOT, 'library', 'std');

const walkStdDisk = (
  dir: string,
  rel = '',
  out = new Map<string, string>(),
): Map<string, string> => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkStdDisk(full, nextRel, out);
    else if (entry.isFile() && entry.name.endsWith('.ashfox')) {
      const spec = virtualLibrarySpecifierFromPath(`library/std/${nextRel}`);
      if (spec) out.set(spec, fs.readFileSync(full, 'utf8'));
    }
  }
  return out;
};

const virtualLibs = walkStdDisk(STD_DIR);

// 1. IEEE 754 binary16 float16 encoder/decoder verification.
{
  assert.equal(float32ToFloat16(0), 0x0000);
  assert.equal(float32ToFloat16(-0), 0x0000);
  assert.equal(float32ToFloat16(1), 0x3c00);
  assert.equal(float32ToFloat16(-1), 0xbc00);
  assert.equal(float32ToFloat16(0.5), 0x3800);
  assert.equal(float32ToFloat16(-2.5), 0xc100);
  assert.equal(float32ToFloat16(65504), 0x7bff);
  assert.equal(float32ToFloat16(100000), 0x7c00);
  assert.equal(float16ToFloat32(0x3c00), 1);
  assert.equal(float16ToFloat32(0xc100), -2.5);
  assert.equal(float16ToFloat32(0x0000), 0);
  const subnormal = 2 ** -15;
  assert.ok(Math.abs(float16ToFloat32(float32ToFloat16(subnormal)) - subnormal) < 1e-7);
}

// 2. Independent reference sampler to verify BAT matrix accuracy across every joint & frame.
const referenceSkinMatrices = (
  document: ProjectDocument,
  clipName: string,
  timeSeconds: number,
  jointIds: readonly string[],
  customIbms?: readonly Mat4[],
): readonly Mat4[] => {
  const unitScale = 1 / 16;
  const visible = effectivelyVisibleSceneNodeIds(document);
  const orderedNodes = Object.values(document.scene.nodes)
    .filter((n) => visible.has(n.id))
    .sort((a, b) => compareText(a.id, b.id));
  const byId = new Map(orderedNodes.map((n) => [n.id, n]));
  const { restTranslationById, restRotationById, restScaleById } = buildRestMaps(
    orderedNodes,
    document,
    unitScale,
  );
  const restWorld = computeWorldMatrices(
    orderedNodes,
    restTranslationById,
    restRotationById,
    restScaleById,
  );
  const clip = Object.values(document.animations).find((c) => c.name === clipName)!;
  const channels = Object.values(clip.channels);
  const worldAtTime = new Map<string, Mat4>();
  const resolveWorld = (id: string): Mat4 => {
    const hit = worldAtTime.get(id);
    if (hit) return hit;
    const node = byId.get(id);
    if (!node) return identityMat4();
    const restPos = restTranslationById.get(id) ?? [0, 0, 0];
    const restRot = restRotationById.get(id) ?? [0, 0, 0];
    const restScale = restScaleById.get(id) ?? [1, 1, 1];
    const posCh = channels.find((c) => c.targetNodeId === id && c.property === 'position');
    const rotCh = channels.find((c) => c.targetNodeId === id && c.property === 'rotation');
    const scaleCh = channels.find((c) => c.targetNodeId === id && c.property === 'scale');
    const pos = posCh
      ? (sampleComposedNumericTransformChannel(posCh, timeSeconds, {
          restValue: restPos,
          translationScale: unitScale,
        }) ?? restPos)
      : restPos;
    const scale = scaleCh
      ? (sampleComposedNumericTransformChannel(scaleCh, timeSeconds, { restValue: restScale }) ??
        restScale)
      : restScale;
    let quat: readonly [number, number, number, number] = canonicalQuaternionFromEuler(restRot);
    if (rotCh && rotCh.keys.length > 0 && rotCh.keys.every((k) => k.quaternion !== undefined)) {
      const restQ = canonicalQuaternionFromEuler(restRot);
      const sorted = [...rotCh.keys].sort((a, b) => a.timeSeconds - b.timeSeconds);
      const qs = sorted.map((k) => mulQuat(restQ, k.quaternion!));
      for (let i = 1; i < qs.length; i += 1) qs[i] = alignQuatHemisphere(qs[i - 1]!, qs[i]!);
      if (timeSeconds <= sorted[0]!.timeSeconds + 1e-6) quat = qs[0]!;
      else if (timeSeconds >= sorted.at(-1)!.timeSeconds - 1e-6) quat = qs.at(-1)!;
      else {
        const idx = sorted.findIndex(
          (_, i) => i < sorted.length - 1 && timeSeconds <= sorted[i + 1]!.timeSeconds + 1e-6,
        );
        const [a, b] = [sorted[idx]!, sorted[idx + 1]!];
        const dt = b.timeSeconds - a.timeSeconds;
        quat =
          Math.abs(timeSeconds - b.timeSeconds) <= 1e-6
            ? qs[idx + 1]!
            : a.interpolation === 'step' || dt <= 1e-6
              ? qs[idx]!
              : slerpQuat(qs[idx]!, qs[idx + 1]!, (timeSeconds - a.timeSeconds) / dt);
      }
    } else if (rotCh && rotCh.keys.length > 0) {
      quat = canonicalQuaternionFromEuler(
        sampleComposedNumericTransformChannel(rotCh, timeSeconds, { restValue: restRot }) ??
          restRot,
      );
    }
    const local = trsMat4(pos, quat, scale);
    const w =
      node.parentId && byId.has(node.parentId)
        ? multiplyMat4(resolveWorld(node.parentId), local)
        : local;
    worldAtTime.set(id, w);
    return w;
  };
  for (const n of orderedNodes) resolveWorld(n.id);
  return jointIds.map((jid, idx) =>
    multiplyMat4(worldAtTime.get(jid)!, customIbms?.[idx] ?? invertAffineMat4(restWorld.get(jid)!)),
  );
};

const verifyBatAccuracy = (
  document: ProjectDocument,
  bat: NonNullable<ReturnType<typeof bakeModelCrowdBat>>,
  customIbms?: readonly Mat4[],
): void => {
  const { metadata, binary, jointIds } = bat;
  assert.equal(metadata.schemaVersion, 1);
  assert.equal(metadata.texelsPerBone, 3);
  assert.equal(metadata.format, 'rgba16f');
  assert.equal(metadata.width, metadata.boneCount * 3);
  assert.equal(binary.byteLength, metadata.boneCount * 3 * metadata.height * 8);
  const view = new DataView(binary.buffer, binary.byteOffset, binary.byteLength);
  for (const [clipName, clipMeta] of Object.entries(metadata.clips)) {
    for (let f = 0; f < clipMeta.frameCount; f += 1) {
      const t =
        clipMeta.frameCount <= 1 ? 0 : (f / (clipMeta.frameCount - 1)) * clipMeta.durationSeconds;
      const expected = referenceSkinMatrices(document, clipName, t, jointIds, customIbms);
      const rowIdx = clipMeta.startRow + f;
      for (let bone = 0; bone < metadata.boneCount; bone += 1) {
        const mat = expected[bone]!;
        for (let row = 0; row < 3; row += 1) {
          const byteOffset = (rowIdx * metadata.width + bone * 3 + row) * 8;
          const actual = [0, 2, 4, 6].map((o) =>
            float16ToFloat32(view.getUint16(byteOffset + o, true)),
          );
          const exp = [mat[row]!, mat[4 + row]!, mat[8 + row]!, mat[12 + row]!];
          for (let col = 0; col < 4; col += 1) {
            const err = Math.abs(actual[col]! - exp[col]!);
            assert.ok(
              err <= 1e-2,
              `clip=${clipName} f=${f} bone=${bone} r=${row} c=${col} err=${err}`,
            );
          }
        }
      }
    }
  }
};

// 3. Compiled goblin_archer AST with crowd = true: size, accuracy, GLTF IBMs, and SHA-256 determinism.
{
  const archerSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'showcase/assets/models/goblin_archer.ashfox'),
    'utf8',
  );
  const goblinKit = fs.readFileSync(
    path.join(REPO_ROOT, 'showcase/assets/module/goblin/goblin_kit.ashfox'),
    'utf8',
  );
  const archerKit = fs.readFileSync(
    path.join(REPO_ROOT, 'showcase/assets/module/goblin/goblin_archer_kit.ashfox'),
    'utf8',
  );
  const archerSkins = fs.readFileSync(
    path.join(REPO_ROOT, 'showcase/assets/module/goblin/goblin_archer_skins.ashfox'),
    'utf8',
  );
  const archerWs = JSON.stringify({
    format: 'ashfox-workspace',
    version: 2,
    name: 'archer_crowd_test',
    packages: [
      {
        name: 'models',
        root: 'assets/models',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          entries: [{ name: 'goblin_archer', path: 'goblin_archer.ashfox' }],
          modules: [],
          dependencies: [{ name: 'shared_modules' }],
        },
      },
      {
        name: 'shared_modules',
        root: 'assets/module/goblin',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          entries: [],
          modules: [
            { subpath: './goblin_kit', path: 'goblin_kit.ashfox' },
            { subpath: './goblin_archer_kit', path: 'goblin_archer_kit.ashfox' },
            { subpath: './goblin_archer_skins', path: 'goblin_archer_skins.ashfox' },
          ],
          dependencies: [],
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
  });
  const compileArcher = () =>
    compileDirectoryWorkspace(
      archerWs,
      [
        { path: 'assets/models/goblin_archer.ashfox', source: archerSrc },
        { path: 'assets/module/goblin/goblin_kit.ashfox', source: goblinKit },
        { path: 'assets/module/goblin/goblin_archer_kit.ashfox', source: archerKit },
        { path: 'assets/module/goblin/goblin_archer_skins.ashfox', source: archerSkins },
      ],
      virtualLibs,
    );

  const [z1, z2] = [compileArcher(), compileArcher()];
  assert.equal(z1.ok && z2.ok, true);
  if (z1.ok && z2.ok && z1.products[0]?.kind === 'model' && z2.products[0]?.kind === 'model') {
    const o1 = openAssetProject({
      workspace: z1.products[0].workspace,
      entry: z1.products[0].entry,
      identity: { id: 'z', revision: '1', createdAt: '2026-01-01T00:00:00.000Z' },
    });
    const o2 = openAssetProject({
      workspace: z2.products[0].workspace,
      entry: z2.products[0].entry,
      identity: { id: 'z', revision: '1', createdAt: '2026-01-01T00:00:00.000Z' },
    });
    assert.equal(o1.ok && o2.ok, true);
    if (o1.ok && o2.ok) {
      const [doc1, doc2] = [o1.project.document, o2.project.document];
      const [bat1, bat2] = [bakeModelCrowdBat(doc1), bakeModelCrowdBat(doc2)];
      assert.ok(bat1 && bat2);
      const clipKeys = Object.keys(bat1.metadata.clips);
      assert.ok(clipKeys.length >= 2 && clipKeys.includes('idle'));
      const firstKey = clipKeys[0]!;
      const secondKey = clipKeys[1]!;
      assert.equal(bat1.metadata.clips[firstKey]!.id, 0);
      assert.equal(bat1.metadata.clips[secondKey]!.id, 1);
      assert.equal(bat1.metadata.clips[firstKey]!.startRow, 0);
      assert.equal(
        bat1.metadata.clips[secondKey]!.startRow,
        bat1.metadata.clips[firstKey]!.frameCount,
      );
      assert.equal(sha256ByteDigest(bat1.binary), sha256ByteDigest(bat2.binary));
      assert.equal(bat1.jsonText, bat2.jsonText);
      verifyBatAccuracy(doc1, bat1);

      const sealed = validateExportTarget(
        adaptProjectForExport(doc1, { target: 'glb', modelPath: 'goblin_archer' }),
        { profileId: 'gltf.2', errorMessage: 'gltf validation failed' },
      ).document;
      const quantizedGltf = buildGltf(sealed);
      const batQuantized = bakeModelCrowdBat(doc1, quantizedGltf);
      assert.ok(batQuantized);
      assert.equal(batQuantized.metadata.normalScale?.length, 3);
      assert.equal(bat1.metadata.normalScale, undefined);
      const skin = quantizedGltf.document.skins![0]!;
      const ibmAcc = quantizedGltf.document.accessors![skin.inverseBindMatrices!]!;
      const ibmBv = quantizedGltf.document.bufferViews![ibmAcc.bufferView]!;
      const ibmView = new DataView(
        quantizedGltf.binary.buffer,
        quantizedGltf.binary.byteOffset + (ibmBv.byteOffset ?? 0) + (ibmAcc.byteOffset ?? 0),
        ibmAcc.count * 64,
      );
      const qIbms = Array.from({ length: ibmAcc.count }, (_, j) =>
        Array.from({ length: 16 }, (__, k) => ibmView.getFloat32(j * 64 + k * 4, true)),
      );
      verifyBatAccuracy(doc1, batQuantized, qIbms);

      const bat15 = bakeModelCrowdBat(doc1, undefined, { fps: 15 });
      assert.ok(bat15 && bat15.metadata.fps === 15 && bat15.metadata.height < bat1.metadata.height);
      verifyBatAccuracy(doc1, bat15);

      // Fail closed if passed a meshopt-compressed IBM view instead of silent fallback.
      const compressedSkin = {
        document: {
          ...quantizedGltf.document,
          bufferViews: quantizedGltf.document.bufferViews!.map((bv, idx) =>
            idx === ibmAcc.bufferView
              ? {
                  ...bv,
                  extensions: {
                    EXT_meshopt_compression: {
                      buffer: 0,
                      byteOffset: 0,
                      byteLength: 16,
                      byteStride: 64,
                      count: ibmAcc.count,
                      mode: 'ATTRIBUTES' as const,
                    },
                  },
                }
              : bv,
          ),
        },
        binary: quantizedGltf.binary,
      } satisfies CompiledGltfSkinSource;
      assert.throws(() => bakeModelCrowdBat(doc1, compressedSkin), /meshopt-compressed/);

      // Non-integer duration * fps (0.25s at 10 fps -> 4 frames) uses uniform timestamps matching shaders.
      const batOdd = bakeModelCrowdBat(doc1, undefined, { fps: 13 });
      assert.ok(batOdd);
      verifyBatAccuracy(doc1, batOdd);

      // Exact STEP key timestamps bake the new key's quaternion rather than the preceding key.
      const stepDoc: ProjectDocument = {
        ...doc1,
        animations: {
          step_clip: {
            id: 'step_clip',
            name: 'step_clip',
            fps: 30,
            durationSeconds: 1,
            loop: 'once',
            channels: {
              ch_step: {
                id: 'ch_step',
                targetNodeId: Object.values(Object.values(doc1.animations)[0]!.channels).find(
                  (c) => c.property === 'rotation',
                )!.targetNodeId,
                property: 'rotation',
                keys: [
                  {
                    id: 'k0',
                    timeSeconds: 0,
                    value: [0, 0, 0],
                    interpolation: 'step',
                    quaternion: [0, 0, 0, 1],
                  },
                  {
                    id: 'k1',
                    timeSeconds: 0.5,
                    value: [0, 90, 0],
                    interpolation: 'step',
                    quaternion: [0, Math.SQRT1_2, 0, Math.SQRT1_2],
                  },
                  {
                    id: 'k2',
                    timeSeconds: 1,
                    value: [0, 0, 0],
                    interpolation: 'step',
                    quaternion: [0, 0, 0, 1],
                  },
                ],
              },
            },
            triggers: {},
          },
        },
      };
      const stepBat = bakeModelCrowdBat(stepDoc, undefined, { fps: 30 });
      assert.ok(stepBat);
      verifyBatAccuracy(stepDoc, stepBat);
      const stepTargetIdx = stepBat.jointIds.indexOf(
        Object.values(stepDoc.animations.step_clip!.channels)[0]!.targetNodeId,
      );
      assert.ok(stepTargetIdx >= 0);
      const row14Off = (14 * stepBat.metadata.width + stepTargetIdx * 3) * 8;
      const row15Off = (15 * stepBat.metadata.width + stepTargetIdx * 3) * 8;
      assert.notDeepEqual(
        stepBat.binary.subarray(row15Off, row15Off + 24),
        stepBat.binary.subarray(row14Off, row14Off + 24),
      );

      // Optimized GLB delivery bakes BAT from uncompressed pre-meshopt quantized skin.
      const textures = new Map(Object.values(doc1.textures).map((t) => [t.source.key, t]));
      const optPromise = exportProductionProjectResolved(
        o1.project,
        { target: 'glb', modelPath: 'goblin_archer' },
        {
          encoding: 'optimized',
          resolveBlob: async (ref) => {
            const t = textures.get(ref.key);
            return t
              ? { bytes: encodeCanonicalPng(rasterizeTexture(doc1, t)), contentType: 'image/png' }
              : null;
          },
        },
      ).then((bundle) => {
        assert.ok(bundle.files.some((f) => f.path === 'goblin_archer.bat.bin'));
        assert.ok(bundle.files.some((f) => f.path === 'goblin_archer.bat.json'));
      });
      (
        globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] }
      ).__ashfoxEngineTestPromises?.push(optPromise);

      console.log(
        `goblin_archer BAT ok: bones=${bat1.metadata.boneCount} tex=${bat1.metadata.width}x${bat1.metadata.height} bytes=${bat1.binary.byteLength} sha256=${sha256ByteDigest(bat1.binary).slice(0, 19)}`,
      );
    }
  }
}
