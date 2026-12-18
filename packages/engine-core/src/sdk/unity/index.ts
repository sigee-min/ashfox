import { encodeBase64Bytes } from '@ashfox/internal-contracts';
import { particleAtlas, SPRITE_SIZE } from '../../../../library/sdk/spec/vfx';
import { shaderDefines, waterDefines, wetnessBindings, wetnessDefines } from '../shaderDefines';
import { nativeSurface, surfaceKernel, surfaceIds, surfaceVariation } from '../nativeSurface';
import { WEATHERING_CLASSES } from '../../../../library/sdk/spec/surface';
import { environment } from '../../../../library/sdk/spec/ambient';
import { WORLD_POINT_LIGHT, worldLightFixtures } from '../../../../library/sdk/spec/lightFixtures';
import { ambienceModels, ambientModels } from './ambient';
import { GAME_WIRE_LIMITS } from '../gameManifest';
import { foliageSampler } from '../../../../library/sdk/spec/foliage';
import {
  resolveSdkMajor,
  type GeneratedSdkFile,
  type SdkGenerationOptions,
  type SdkMajor,
  type SdkTargetStrategy,
} from '../contract';
import { readSdkAdapterFile, readSdkCoreFile } from '../library';
import { emitUnityHookSchemas } from '../nativeHookSchemas';
import { POINT_SHADOW_MAP_SIZE } from '../../../../library/sdk/spec/pointShadows';
import { WORLD_FACE_EDGE, WORLD_LIGHT_BAKE } from '../../../../library/sdk/spec/worldManifest';
import { WORLD_WATER_TUNING, formatShaderFloat } from '../../settings';
import { MAX_SHADOW_LIGHTS, buildUnityRuntimeTuningBlock } from '../nativeTuning';
import {
  buildUnityLookProjection,
  buildUnityWire,
  extractMarkedSection,
  injectRequiredMarker,
  injectRequiredMarkers,
} from '../worldWire';

const unityFile = (fileName: string, content: string): GeneratedSdkFile =>
  Object.freeze({ target: 'unity', fileName, content });

const unitySection = (source: string, tag: string, label: string): string =>
  extractMarkedSection(source, `// @ashfox:${tag}-start`, `// @ashfox:${tag}-end`, label);

const injectMarker = (source: string, marker: string, insertion: string): string =>
  source.replaceAll(marker, insertion);

const applyNamespaceAndBanner = (source: string, ns: string, banner: string): string => {
  const renamed =
    ns === 'Ashfox.Runtime'
      ? source
      : source.replace('namespace Ashfox.Runtime', `namespace ${ns}`);
  return banner + renamed;
};

const adapterFileName = (major: SdkMajor<'unity'>): string =>
  `Adapter${major[0]!.toUpperCase()}${major.slice(1)}.cs`;

const actorShader = (
  major: SdkMajor<'unity'>,
  defines: string,
  lighting: string,
  kernel: string,
): string => {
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
    ['TINT_BITS', String(WORLD_FACE_EDGE.tintBits)],
    ['TINT_MAX', String(WORLD_LIGHT_BAKE.tintLevels - 1)],
    ['TINT_STEP', formatShaderFloat(WORLD_LIGHT_BAKE.tintStep)],
    [
      'BLOCK_RANGE',
      formatShaderFloat(
        WORLD_LIGHT_BAKE.blockLightLevels * WORLD_LIGHT_BAKE.blockLightSubdivisions,
      ),
    ],
    ...wetnessBindings,
  ]);

const unityLighting = (major: SdkMajor<'unity'>) =>
  [
    '#define _CLEARCOAT 1',
    '#define _SPECULAR_SETUP 1',
    unityPomDefines(),
    readSdkAdapterFile('unity', major, 'shaders/LightBake.hlsl'),
    readSdkAdapterFile('unity', major, 'shaders/PointLight.hlsl'),
  ].join('\n');

const emitUnityShaders = (major: SdkMajor<'unity'>) => {
  const wetDefines = wetnessDefines('unity');
  const lighting = unityLighting(major);
  const crowdShader = injectMarker(
    readSdkAdapterFile('unity', major, 'shaders/AshfoxCrowdSkin.shader'),
    '      // @ashfox:tuning',
    wetDefines,
  );
  const terrainArrayRaw = readSdkAdapterFile(
    'unity',
    major,
    'shaders/AshfoxWorldTerrainArray.shader',
  );
  const terrainArrayShader = injectMarker(
    terrainArrayRaw.replace(
      '// @ashfox:terrain-lit',
      nativeSurface('hlsl') + '\n' + readSdkAdapterFile('unity', major, 'shaders/TerrainLit.hlsl'),
    ),
    '            // @ashfox:tuning',
    lighting,
  );
  const waterShader = injectMarker(
    readSdkAdapterFile('unity', major, 'shaders/AshfoxWorldWater.shader').replace(
      '            // @ashfox:water-kernels',
      readSdkAdapterFile('unity', major, 'shaders/WaterKernels.hlsl'),
    ),
    '            // @ashfox:tuning',
    waterDefines('unity'),
  );
  const foliageMaskShader = injectMarker(
    readSdkAdapterFile('unity', major, 'shaders/AshfoxWorldFoliageMask.shader').replace(
      '// @ashfox:foliage',
      foliageSampler('unity'),
    ),
    '            // @ashfox:tuning',
    wetDefines,
  );
  const leafBlockShader = actorShader(major, wetDefines, lighting, surfaceKernel(terrainArrayRaw));
  return {
    crowdShader,
    terrainArrayShader,
    waterShader,
    foliageMaskShader,
    leafBlockShader,
  };
};

const composeWorldAdapter = (major: SdkMajor<'unity'>, source: string): string =>
  [
    unitySection(source, 'adapter-world', `adapter world in ${adapterFileName(major)}`),
    readSdkAdapterFile('unity', major, 'PointPool.cs'),
    readSdkCoreFile('unity', 'PointSchedule.cs'),
    readSdkCoreFile('unity', 'PointLights.cs'),
    injectRequiredMarker(
      readSdkCoreFile('unity', 'WorldLook.cs'),
      '                // @ashfox:look-projection',
      buildUnityLookProjection(),
      'WorldLook.cs',
    ),
    readSdkCoreFile('unity', 'Ambience.cs'),
    readSdkCoreFile('unity', 'AmbientFrame.cs').replace(
      '// @ashfox:weather',
      Object.values(environment.profiles)
        .map(
          ({ preset, wetness, impact, cloud }) =>
            '[' +
            JSON.stringify(preset) +
            '] = new WeatherResponse { wetness = ' +
            wetness +
            'f, cloud = ' +
            cloud +
            'f, impact = ' +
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
  major: SdkMajor<'unity'>,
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
    readSdkCoreFile('unity', 'AssetInstances.cs'),
  ]
    .join('\n')
    .replace('@BAT_VERSION@', String(GAME_WIRE_LIMITS.crowdBatVersion))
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

const ambientFiles = (major: SdkMajor<'unity'>) => [
  unityFile(
    'AshfoxParticles.shader',
    readSdkAdapterFile('unity', major, 'shaders/AshfoxParticles.shader').replace(
      '// @ashfox:point-light',
      unityPomDefines() + '\n' + readSdkAdapterFile('unity', major, 'shaders/PointLight.hlsl'),
    ),
  ),
];

const emitUnitySdk = (options?: SdkGenerationOptions): readonly GeneratedSdkFile[] => {
  const major: SdkMajor<'unity'> = resolveSdkMajor('unity', options?.major);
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
  const runtimeCs =
    applyNamespaceAndBanner(runtimeRaw, ns, manifestNote)
      .replace('/* @ashfox:surface-ids */', JSON.stringify(surfaceIds).slice(1, -1))
      .replace('/* @ashfox:climates */', JSON.stringify(WEATHERING_CLASSES).slice(1, -1))
      .replace(
        '/* @ashfox:variations */',
        Object.entries(surfaceVariation)
          .map(([name, mode]) => 'case "' + name + '": variation = ' + mode + '; break;')
          .join(' '),
      ) + (hookSchemaLines.length > 0 ? `${hookSchemaLines.join('\n')}\n` : '');
  const actorRaw = `${unitySection(actorCoreSrc, 'actor', 'actor in ActorCore.cs')}\n`;
  const actorCs = applyNamespaceAndBanner(actorRaw, ns, '');
  return Object.freeze([
    unityFile('AshfoxRuntime.cs', runtimeCs),
    unityFile('AshfoxAssetActor.cs', actorCs),
    ...ambientFiles(major),
    unityFile('AshfoxWorldWater.shader', shaders.waterShader),
    unityFile('AshfoxWorldTerrainArray.shader', shaders.terrainArrayShader),
    unityFile(
      'AshfoxPointDepth.shader',
      readSdkAdapterFile('unity', major, 'shaders/PointDepth.shader'),
    ),
    unityFile('AshfoxWorldFoliageMask.shader', shaders.foliageMaskShader),
    unityFile('AshfoxWorldLeafBlock.shader', shaders.leafBlockShader),
  ]);
};

export const UNITY_SDK_STRATEGY: SdkTargetStrategy = Object.freeze({
  target: 'unity',
  files: emitUnitySdk,
});
