import { encodeBase64Bytes } from '@ashfox/internal-contracts';
import { particleAtlas, SPRITE_SIZE } from '../../../../library/sdk/spec/vfx';
import {
  lightBakeBindings,
  shaderDefines,
  waterDefines,
  wetnessBindings,
  wetnessDefines,
} from '../shaderDefines';
import { postDefines } from '../post';
import { nativeSurface, surfaceKernel, surfaceIds, surfaceVariation } from '../nativeSurface';
import { WEATHERING_CLASSES } from '../../../../library/sdk/spec/surface';
import { environment } from '../../../../library/sdk/spec/ambient';
import { WORLD_POINT_LIGHT, worldLightFixtures } from '../../../../library/sdk/spec/lightFixtures';
import { ambienceModels, ambientModels } from './ambient';
import { foliageSampler } from '../../../../library/sdk/spec/foliage';
import type { SdkGenerationOptions } from '../contract';

interface LegacyUnityFile {
  readonly target: 'unity';
  readonly fileName: string;
  readonly content: string;
}

const resolveUnityMajor = (major?: string): 'v6' => {
  if (major === undefined || major === 'v6') return 'v6';
  throw new Error(
    `Unsupported major version "${major}" for SDK target "unity"; supported majors: v6.`,
  );
};
import { readSdkAdapterFile, readSdkCoreFile } from '../library';
import {
  discoverLookPhase2Inventory,
  renderUnityProducerRegistry,
} from '../temporalCamera/discovery';
import { emitUnityHookSchemas } from '../nativeHookSchemas';
import { POINT_SHADOW_MAP_SIZE } from '../../../../library/sdk/spec/pointShadows';
import { WORLD_WATER_TUNING, formatShaderFloat } from '../../settings';
import { MAX_SHADOW_LIGHTS, buildUnityRuntimeTuningBlock } from '../nativeTuning';
import { buildUnityWire, extractMarkedSection, injectRequiredMarkers } from '../worldWire';

const unityFile = (fileName: string, content: string): LegacyUnityFile =>
  Object.freeze({ target: 'unity', fileName, content });

const unitySection = (source: string, tag: string, label: string): string =>
  extractMarkedSection(source, `// @ashfox:${tag}-start`, `// @ashfox:${tag}-end`, label);

const applyNamespaceAndBanner = (source: string, ns: string, banner: string): string => {
  const renamed =
    ns === 'Ashfox.Runtime'
      ? source
      : source.replace('namespace Ashfox.Runtime', `namespace ${ns}`);
  return banner + renamed;
};

const adapterFileName = (major: 'v6'): string =>
  `Adapter${major[0]!.toUpperCase()}${major.slice(1)}.cs`;

const actorShader = (major: 'v6', defines: string, lighting: string, kernel: string): string => {
  const source = readSdkAdapterFile('unity', major, 'shaders/AshfoxWorldLeafBlock.shader').replace(
    '// @ashfox:foliage',
    foliageSampler('unity'),
  );
  const shared = unitySection(
    source,
    'actor-input',
    'actor texture and wetness bindings',
  ).replaceAll('fixed4', 'half4');
  const uv = unitySection(source, 'actor-uv', 'actor UV mapping');
  const sway = unitySection(source, 'sway', 'leaf displacement').replaceAll('v.texcoord1', 'v.uv1');
  const projection = unitySection(
    readSdkAdapterFile('unity', major, 'shaders/PointDepth.shader'),
    'point-projection',
    'point shadow projection',
  );
  const urp = readSdkAdapterFile('unity', major, 'shaders/ActorLit.hlsl')
    .replace('// @ashfox:actor-input', [shared, uv, kernel, nativeSurface('hlsl')].join('\n'))
    .replace('// @ashfox:sway', sway)
    .replace('// @ashfox:point-projection', projection)
    .replace('// @ashfox:lighting', lighting);
  return source.replace('// @ashfox:urp-actor', urp).replace('        // @ashfox:tuning', defines);
};

const unityPomDefines = (): string =>
  shaderDefines('unity', [
    ['POM_MID_TIER_MAX_M', formatShaderFloat(WORLD_WATER_TUNING.pomMidTierMaxM)],
    ['MAX_CUBES', String(MAX_SHADOW_LIGHTS)],
    ['FACE_SIZE', formatShaderFloat(POINT_SHADOW_MAP_SIZE)],
    ...lightBakeBindings('unity'),
    ...wetnessBindings,
  ]);

const unityLighting = (major: 'v6') =>
  [
    '#define _CLEARCOAT 1',
    '#define _SPECULAR_SETUP 1',
    unityPomDefines(),
    readSdkAdapterFile('unity', major, 'shaders/LightBake.hlsl'),
    readSdkAdapterFile('unity', major, 'shaders/PointLight.hlsl'),
  ].join('\n');

const emitUnityShaders = (major: 'v6') => {
  const wetDefines = wetnessDefines('unity');
  const lighting = unityLighting(major);
  const crowdShader = readSdkAdapterFile(
    'unity',
    major,
    'shaders/AshfoxCrowdSkin.shader',
  ).replaceAll('      // @ashfox:tuning', wetDefines);
  const terrainArrayRaw = readSdkAdapterFile(
    'unity',
    major,
    'shaders/AshfoxWorldTerrainArray.shader',
  );
  const terrainArrayShader = terrainArrayRaw
    .replace(
      '// @ashfox:terrain-lit',
      nativeSurface('hlsl') + '\n' + readSdkAdapterFile('unity', major, 'shaders/TerrainLit.hlsl'),
    )
    .replaceAll('            // @ashfox:tuning', lighting);
  const waterShader = readSdkAdapterFile('unity', major, 'shaders/AshfoxWorldWater.shader')
    .replace(
      '            // @ashfox:water-kernels',
      readSdkAdapterFile('unity', major, 'shaders/WaterKernels.hlsl'),
    )
    .replaceAll('            // @ashfox:tuning', waterDefines('unity'));
  const foliageMaskShader = readSdkAdapterFile(
    'unity',
    major,
    'shaders/AshfoxWorldFoliageMask.shader',
  )
    .replace('// @ashfox:foliage', foliageSampler('unity'))
    .replaceAll('            // @ashfox:tuning', wetDefines);
  const leafBlockShader = actorShader(major, wetDefines, lighting, surfaceKernel(terrainArrayRaw));
  return {
    crowdShader,
    terrainArrayShader,
    waterShader,
    foliageMaskShader,
    leafBlockShader,
  };
};

const composeWorldAdapter = (major: 'v6', source: string): string =>
  [
    unitySection(source, 'adapter-world', `adapter world in ${adapterFileName(major)}`),
    readSdkAdapterFile('unity', major, 'PointPool.cs'),
    readSdkCoreFile('unity', 'PointSchedule.cs'),
    readSdkCoreFile('unity', 'PointLights.cs'),
    readSdkCoreFile('unity', 'WorldLook.cs'),
    readSdkCoreFile('unity', 'Ambience.cs'),
    readSdkCoreFile('unity', 'AmbientFrame.cs').replace(
      '// @ashfox:weather',
      Object.values(environment.profiles)
        .map(
          ({
            preset,
            wetness,
            impact,
            cloud,
            precipKind,
            precipIntensity,
            puddleLevel,
            rippleRate,
          }) =>
            '[' +
            JSON.stringify(preset) +
            '] = new WeatherResponse { wetness = ' +
            wetness +
            'f, cloud = ' +
            cloud +
            'f, rain = ' +
            (precipKind === 'rain' ? precipIntensity : 0) +
            'f, puddleLevel = ' +
            puddleLevel +
            'f, rippleRate = ' +
            rippleRate +
            'f, hasRain = true, hasPuddleLevel = true, hasRippleRate = true, impact = ' +
            JSON.stringify(impact) +
            ' },',
        )
        .join('\n                '),
    ),
    readSdkCoreFile('unity', 'WeatherGrid.cs'),
    readSdkAdapterFile('unity', major, 'AmbientDraw.cs')
      .replace('@SIZE@', String(SPRITE_SIZE))
      .replace('@HEIGHT@', String(particleAtlas().length / 4 / SPRITE_SIZE))
      .replace('@ATLAS@', encodeBase64Bytes(particleAtlas())),
  ].join('\n');

const composeUnityRuntime = (
  major: 'v6',
  crowdShader: string,
  terrainArrayShader: string,
  actorCoreSrc: string,
): string => {
  const waterAtmoSrc = [
    readSdkCoreFile('unity', 'WetBinding.cs'),
    readSdkCoreFile('unity', 'WaterAndAtmoMath.cs'),
  ].join('\n');
  const adapterFile = adapterFileName(major);
  const adapterSrc = readSdkAdapterFile('unity', major, adapterFile);
  const manifest = [
    readSdkCoreFile('unity', 'ManifestAndStream.cs'),
    readSdkCoreFile('unity', 'VertexStreams.cs'),
    readSdkCoreFile('unity', 'WorldBatch.cs'),
    readSdkCoreFile('unity', 'WorldChunks.cs'),
    readSdkCoreFile('unity', 'WorldQueries.cs'),
    readSdkCoreFile('unity', 'AssetRuntime.cs'),
    readSdkCoreFile('unity', 'PostGraph.cs'),
    readSdkCoreFile('unity', 'AssetInstances.cs'),
  ]
    .join('\n')
    .replace(
      '// @ashfox:life-models',
      () =>
        ambienceModels() +
        '\n' +
        ambientModels() +
        '\n' +
        readSdkCoreFile('unity', 'LifeModels.cs'),
    );
  return injectRequiredMarkers(manifest, 'ManifestAndStream.cs', [
    ['    // @ashfox:tuning-types', buildUnityRuntimeTuningBlock(crowdShader, terrainArrayShader)],
    ['/* @ashfox:point-shadow */', String(WORLD_POINT_LIGHT.shadow)],
    [
      '// @ashfox:fixture-weights',
      worldLightFixtures
        .entries()
        .map(([id, weight]) => `{ ${JSON.stringify(id)}, ${weight}d },`)
        .join('\n            '),
    ],
    [
      '    // @ashfox:wet-binding',
      `// @ashfox:wet-binding-start\n${unitySection(waterAtmoSrc, 'wet-binding', 'wet binding in WaterAndAtmoMath.cs')}\n// @ashfox:wet-binding-end`,
    ],
    [
      '    // @ashfox:adapter-draw',
      unitySection(adapterSrc, 'adapter-draw', `adapter draw in ${adapterFile}`),
    ],
    [
      '    // @ashfox:crowd-core',
      unitySection(actorCoreSrc, 'crowd-core', 'crowd core in ActorCore.cs'),
    ],
    [
      '        // @ashfox:water-grid',
      unitySection(waterAtmoSrc, 'water-grid', 'water grid in WaterAndAtmoMath.cs'),
    ],
    [
      '        // @ashfox:water-and-atmo',
      unitySection(waterAtmoSrc, 'water-and-atmo', 'water/atmo math in WaterAndAtmoMath.cs'),
    ],
    ['        // @ashfox:adapter-world', composeWorldAdapter(major, adapterSrc)],
    ['    // @ashfox:world-wire', buildUnityWire()],
  ]);
};

export const emitUnitySdk = (options?: SdkGenerationOptions): readonly LegacyUnityFile[] => {
  const major = resolveUnityMajor(options?.major);
  const ns = options?.namespace ?? 'Ashfox.Runtime';
  const manifestNote = options?.assetIds
    ? `// Manifest assets (${options.assetIds.length}): ${options.assetIds.join(', ')}\n`
    : '';
  const hookSchemaLines = emitUnityHookSchemas(options?.hookSchemas ?? [], {
    namespace: options?.hookNamespace ?? 'Ashfox.Hooks',
    ...(options?.classPrefix ? { classPrefix: options.classPrefix } : {}),
  });
  const shaders = emitUnityShaders(major);
  const actorCoreSrc = [
    readSdkCoreFile('unity', 'Crowd.cs'),
    readSdkCoreFile('unity', 'ActorWet.cs'),
    readSdkCoreFile('unity', 'ActorCore.cs'),
  ].join('\n');
  const runtimeRaw = composeUnityRuntime(
    major,
    shaders.crowdShader,
    shaders.terrainArrayShader,
    actorCoreSrc,
  );
  const inventory = discoverLookPhase2Inventory('unity', major);
  const p2IdsExpr = renderUnityProducerRegistry(inventory);
  const runtimeCs =
    applyNamespaceAndBanner(runtimeRaw, ns, manifestNote)
      .replace('/* @ashfox:surface-ids */', JSON.stringify(surfaceIds).slice(1, -1))
      .replace('/* @ashfox:climates */', JSON.stringify(WEATHERING_CLASSES).slice(1, -1))
      .replace('/* @ashfox:p2-producer-ids */ Array.Empty<string>()', p2IdsExpr)
      .replace(
        '/* @ashfox:variations */',
        Object.entries(surfaceVariation)
          .map(([name, mode]) => 'case "' + name + '": variation = ' + mode + '; break;')
          .join(' '),
      ) + (hookSchemaLines.length > 0 ? `${hookSchemaLines.join('\n')}\n` : '');
  const actorRaw = `${unitySection(actorCoreSrc, 'actor', 'actor in ActorCore.cs')}\n`;
  const actorCs = applyNamespaceAndBanner(actorRaw, ns, '');
  const p2CoreFiles = inventory.producers.flatMap((p) =>
    p.core.map((file) =>
      unityFile(`Ashfox_${file.module}_${file.relativePath.replace(/\//gu, '_')}`, file.content),
    ),
  );
  const p2ShaderFiles = inventory.producers.flatMap((p) =>
    p.shaders.map((file) =>
      unityFile(`Ashfox_${file.module}_${file.relativePath.replace(/\//gu, '_')}`, file.content),
    ),
  );
  return Object.freeze([
    unityFile('AshfoxRuntime.cs', runtimeCs),
    unityFile('AshfoxAssetActor.cs', actorCs),
    unityFile(
      'AshfoxParticles.shader',
      readSdkAdapterFile('unity', major, 'shaders/AshfoxParticles.shader').replace(
        '// @ashfox:point-light',
        unityPomDefines() + '\n' + readSdkAdapterFile('unity', major, 'shaders/PointLight.hlsl'),
      ),
    ),
    unityFile('AshfoxWorldWater.shader', shaders.waterShader),
    unityFile('AshfoxWorldTerrainArray.shader', shaders.terrainArrayShader),
    unityFile(
      'AshfoxPointDepth.shader',
      readSdkAdapterFile('unity', major, 'shaders/PointDepth.shader'),
    ),
    unityFile('AshfoxWorldFoliageMask.shader', shaders.foliageMaskShader),
    unityFile('AshfoxWorldLeafBlock.shader', shaders.leafBlockShader),
    unityFile(
      'AshfoxPostProcess.shader',
      readSdkAdapterFile('unity', major, 'shaders/PostProcess.shader').replace(
        '// @ashfox:post-defines',
        postDefines('unity'),
      ),
    ),
    ...p2CoreFiles,
    ...p2ShaderFiles,
  ]);
};
