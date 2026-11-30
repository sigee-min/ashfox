import {
  SDK_TARGETS,
  generateRuntimeSdk,
  type CrowdBatMetadata,
  type GeneratedSdkFile,
  type ModelDamageStateMeta,
  type SdkManifestAsset,
  type SdkManifestInput,
  type SdkTarget,
} from '@ashfox/engine-core';
import { compareText, decodeUtf8 } from '@ashfox/internal-contracts';
import type { Artifact, Catalog, CatalogAsset } from './contract';

export const normalizeSdkTargets = (targets: readonly SdkTarget[]): readonly SdkTarget[] => {
  const chosen = new Set(targets);
  return SDK_TARGETS.filter((target) => chosen.has(target));
};

const readHooksMeta = (
  hooksPath: string | undefined,
  artifactMap: ReadonlyMap<string, Uint8Array>,
): { readonly colliders?: unknown; readonly damageState?: ModelDamageStateMeta } => {
  if (!hooksPath) return {};
  const bytes = artifactMap.get(hooksPath);
  if (!bytes) return {};
  try {
    const parsed = JSON.parse(decodeUtf8(bytes)) as {
      colliders?: unknown;
      damageState?: ModelDamageStateMeta;
    };
    return {
      ...(parsed.colliders !== undefined ? { colliders: parsed.colliders } : {}),
      ...(parsed.damageState !== undefined ? { damageState: parsed.damageState } : {}),
    };
  } catch {
    return {};
  }
};

const toSoundSdkAsset = (asset: CatalogAsset, hooksPath: string | undefined): SdkManifestAsset => {
  const variantsMeta = 'variants' in asset.metadata ? asset.metadata.variants : [];
  const variants = variantsMeta.map((variant) => {
    const file = asset.files.find((f) => f.path.endsWith(`/${variant.id}.wav`))?.path ?? '';
    return {
      id: variant.id,
      file,
      durationSeconds: variant.frames / variant.sample_rate,
      sampleRate: variant.sample_rate,
      channels: variant.channels,
      playback: variant.playback,
      ...(variant.playback.kind === 'loop'
        ? {
            loopStartSample: variant.playback.startFrame,
            loopEndSample: variant.playback.endFrame,
          }
        : {}),
    };
  });
  return {
    id: asset.id,
    kind: 'sound',
    codec: 'wav',
    variants,
    ...(hooksPath ? { hooks: hooksPath } : {}),
  };
};

const readCrowdMeta = (
  batBinPath: string | undefined,
  batJsonPath: string | undefined,
  artifactMap: ReadonlyMap<string, Uint8Array>,
): SdkManifestAsset['crowd'] => {
  if (!batBinPath || !batJsonPath) return undefined;
  const bytes = artifactMap.get(batJsonPath);
  if (!bytes) return undefined;
  try {
    const parsed = JSON.parse(decodeUtf8(bytes)) as CrowdBatMetadata;
    return {
      texture: batBinPath,
      meta: batJsonPath,
      boneCount: parsed.boneCount,
      texelsPerBone: parsed.texelsPerBone,
      width: parsed.width,
      height: parsed.height,
      fps: parsed.fps,
      format: parsed.format,
      ...(parsed.normalScale ? { normalScale: parsed.normalScale } : {}),
      clips: parsed.clips,
    };
  } catch {
    return undefined;
  }
};

const toWorldSdkAsset = (asset: CatalogAsset, paths: readonly string[]): SdkManifestAsset => {
  const worldJsonPath = paths.find((p) => p.endsWith('.world.json'));
  const horizonPath =
    paths.find((p) => p.endsWith('world_horizon.glb')) ?? paths.find((p) => p.endsWith('.glb'));
  return {
    id: asset.id,
    kind: 'world',
    ...(worldJsonPath ? { path: worldJsonPath, meta: worldJsonPath } : {}),
    ...(horizonPath ? { model: horizonPath } : {}),
  };
};

const toCatalogSdkAsset = (
  asset: CatalogAsset,
  artifactMap: ReadonlyMap<string, Uint8Array>,
): SdkManifestAsset | null => {
  if (asset.kind === 'pack') return null;
  const paths = asset.files.map((f) => f.path);
  if (asset.kind === 'world') return toWorldSdkAsset(asset, paths);
  const glbPath = paths.find((p) => p.endsWith('.glb'));
  const pngPath = paths.find((p) => p.endsWith('.png'));
  const hooksPath = paths.find((p) => p.endsWith('.hooks.json'));
  const vfxPath = paths.find((p) => p.endsWith('.vfx.json'));
  const structPath = paths.find((p) => p.endsWith('.structure.json'));
  const batBinPath = paths.find((p) => p.endsWith('.bat.bin'));
  const batJsonPath = paths.find((p) => p.endsWith('.bat.json'));
  if (asset.kind === 'sound') return toSoundSdkAsset(asset, hooksPath);
  if (asset.kind === 'sprite') {
    return { id: asset.id, kind: 'sprite', ...(pngPath ? { image: pngPath } : {}) };
  }
  const meta = readHooksMeta(hooksPath, artifactMap);
  const crowd = readCrowdMeta(batBinPath, batJsonPath, artifactMap);
  const clips = 'clips' in asset.metadata ? asset.metadata.clips : undefined;
  return {
    id: asset.id,
    kind: asset.kind,
    ...(glbPath ? { model: glbPath } : {}),
    ...(structPath ? { meta: structPath } : {}),
    ...(vfxPath ? { vfxSpec: vfxPath } : {}),
    ...(hooksPath ? { hooks: hooksPath } : {}),
    ...(clips ? { clips } : {}),
    ...(meta.colliders !== undefined ? { colliders: meta.colliders } : {}),
    ...(meta.damageState !== undefined ? { damageState: meta.damageState } : {}),
    ...(crowd ? { crowd } : {}),
  };
};

export const buildSdkManifest = (
  workspaceName: string,
  catalog: Catalog,
  artifacts: readonly Artifact[],
): SdkManifestInput => {
  const artifactMap = new Map(artifacts.map((a) => [a.path, a.bytes]));
  const assets: SdkManifestAsset[] = [];
  for (const entry of catalog.assets) {
    const converted = toCatalogSdkAsset(entry, artifactMap);
    if (converted) assets.push(converted);
  }
  assets.sort((a, b) => compareText(a.id, b.id));
  return { name: workspaceName, assets };
};

/** Generate deterministic runtime SDK files for the selected engine targets. */
export const generateBundleRuntimeSdk = (
  workspaceName: string,
  catalog: Catalog,
  artifacts: readonly Artifact[],
  targets: readonly SdkTarget[],
): readonly GeneratedSdkFile[] => {
  const orderedTargets = normalizeSdkTargets(targets);
  if (orderedTargets.length === 0) return [];
  const manifest = buildSdkManifest(workspaceName, catalog, artifacts);
  return orderedTargets.flatMap((target) => generateRuntimeSdk(target, manifest));
};
