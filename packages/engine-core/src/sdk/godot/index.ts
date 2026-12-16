import { aerialDefines, waterDefines, wetnessDefines } from '../shaderDefines';
import { nativeSurface, surfaceKernel, surfaceIds, surfaceVariation } from '../nativeSurface';
import { WEATHERING_CLASSES } from '../../../../library/sdk/spec/surface';
import {
  MAX_CROWD_BAT_AXIS_TEXELS,
  MAX_CROWD_BAT_BYTES,
} from '../../export/targets/gltf/animation/crowdLayout';
import { MAX_DECODED_VIEW_BYTES } from '../../export/targets/gltf/mesh/meshoptSpec';
import { ambientClasses, ambientTypes, ambientRuntime } from './ambient';
import { gradeShader } from '../grade';
import { foliageSampler } from '../../../../library/sdk/spec/foliage';
import {
  resolveSdkMajor,
  type GeneratedSdkFile,
  type SdkGenerationOptions,
  type SdkMajor,
  type SdkTargetStrategy,
} from '../contract';
import { readSdkAdapterFile, readSdkCoreFile } from '../library';
import { emitGodotHookSchemas } from './hookSchemas';
import {
  buildGodotOffhandIkConsts,
  buildGodotRuntimeTuningConsts,
  buildBakeDefines,
  buildFaceSamples,
  buildGodotTerrainArrDefines,
} from './tuning';
import { buildGodotWire, resolvedWaterClass } from './worldWire';
import { extractMarkedSection, injectRequiredMarker } from '../worldWire';

const godotSection = (source: string, tag: string, label: string): string =>
  extractMarkedSection(source, `# @ashfox:${tag}-start`, `# @ashfox:${tag}-end`, label);

const extractCrowdBase = (source: string): string =>
  extractMarkedSection(
    source,
    '// @ashfox:crowd-base-start',
    '// @ashfox:crowd-base-end',
    'crowd base in ashfox_crowd_skin.gdshader',
  );

const buildGodotShaderConsts = (major: SdkMajor<'godot'>): string => {
  const camera = readSdkAdapterFile('godot', major, 'shaders/camera.glsl').replace(
    '// @kernel',
    readSdkAdapterFile('godot', major, 'shaders/ashfox_camera.gdshaderinc'),
  );
  const bake =
    buildBakeDefines() +
    '\n' +
    readSdkAdapterFile('godot', major, 'shaders/light_bake.glsl').replace(
      '// @face-samples',
      buildFaceSamples(),
    );
  const direct = '\n' + readSdkAdapterFile('godot', major, 'shaders/direct_light.glsl');
  const host = nativeSurface('gdshader');
  const terrainArrShader =
    readSdkAdapterFile('godot', major, 'shaders/ashfox_terrain_arr.gdshader')
      .replace('// @ashfox:tuning', buildGodotTerrainArrDefines() + '\n' + bake)
      .replace(
        '// @ashfox:terrain-inputs',
        readSdkAdapterFile('godot', major, 'shaders/terrain_inputs.glsl'),
      )
      .replace(
        '\t// @ashfox:terrain-frame',
        readSdkAdapterFile('godot', major, 'shaders/terrain_frame.glsl'),
      )
      .replace('// @ashfox:surface-host', host) + direct;
  const wetDefines = wetnessDefines('godot');
  const surfaceDefines = wetDefines + '\n' + aerialDefines('godot');
  const floraShader = readSdkAdapterFile('godot', major, 'shaders/ashfox_world_foliage.gdshader')
    .replace('// @ashfox:foliage', foliageSampler('godot'))
    .replace('// @ashfox:tuning', surfaceDefines);
  const scatterShader =
    readSdkAdapterFile('godot', major, 'shaders/ashfox_world_scatter.gdshader')
      .replace('// @ashfox:tuning', surfaceDefines + '\n' + bake)
      .replace('// @ashfox:surface-host', surfaceKernel(terrainArrShader) + '\n' + host) + direct;
  const crowdBase = extractCrowdBase(
    readSdkAdapterFile('godot', major, 'shaders/ashfox_crowd_skin.gdshader'),
  ).replace('// @ashfox:tuning', wetDefines);
  return [
    ambientTypes(major, bake),
    'const CAMERA_COMPUTE := ' + JSON.stringify(camera),
    `const POINT_DEPTH := ${JSON.stringify(readSdkAdapterFile('godot', major, 'shaders/point_depth.gdshader'))}`,
    `const CROWD_SHADER_BASE := ${JSON.stringify(crowdBase)}`,
    `const ASHFOX_WORLD_FLORA_SHADER := ${JSON.stringify(floraShader)}`,
    `const ASHFOX_WORLD_SCATTER_SHADER := ${JSON.stringify(scatterShader)}`,
    `const ASHFOX_TERRAIN_ARRAY_SHADER := ${JSON.stringify(terrainArrShader)}`,
  ].join('\n');
};

const composeCore = (
  name: string,
  parts: readonly string[],
  template = readSdkCoreFile('godot', name),
): string =>
  parts.reduce(
    (source, part) =>
      injectRequiredMarker(
        source,
        `# @ashfox:${part}`,
        readSdkCoreFile('godot', part + '.gd').trimEnd(),
        name,
      ),
    template,
  );

const composeAdapter = (major: SdkMajor<'godot'>, name: string, parts: readonly string[]): string =>
  composeCore(name, parts, readSdkAdapterFile('godot', major, name));

const godotBatLimits = `const BAT_MAX_AXIS := ${MAX_CROWD_BAT_AXIS_TEXELS}\nconst BAT_MAX_BYTES := ${MAX_CROWD_BAT_BYTES}`;

const waterReceiver = (major: SdkMajor<'godot'>): string => {
  const read = (file: string) => readSdkAdapterFile('godot', major, 'shaders/' + file);
  const water = read('ashfox_world_water.gdshader');
  const fragment = read('water_fragment.glsl');
  const section = (source: string, tag: string) =>
    extractMarkedSection(source, `// @ashfox:${tag}-start`, `// @ashfox:${tag}-end`, tag);
  const kernel = (tag: string) =>
    extractMarkedSection(
      water,
      `// @ashfox:generated-start ${tag}`,
      `// @ashfox:generated-end ${tag}`,
      tag,
    );
  return read('receiver.glsl')
    .replace('// @ashfox:tuning', waterDefines('godot'))
    .replace('// @ashfox:sky', section(water, 'sky'))
    .replace('// @ashfox:motion', kernel('waterMotion'))
    .replace('// @ashfox:displace', section(water, 'displace'))
    .replace('// @ashfox:noise', kernel('noise'))
    .replace('// @ashfox:wetness', kernel('wetness'))
    .replace('// @ashfox:ripple', section(fragment, 'ripple'))
    .replace('// @ashfox:surface', section(fragment, 'surface'));
};

const composeSsr = (major: SdkMajor<'godot'>): string =>
  [
    `const SSR_RECEIVER := ${JSON.stringify(waterReceiver(major))}`,
    `const SSR_SHADER := ${JSON.stringify(readSdkAdapterFile('godot', major, 'shaders/ssr.glsl'))}`,
    readSdkCoreFile('godot', 'ssr.gd'),
    readSdkAdapterFile('godot', major, 'ssr.gd'),
  ].join('\n');

const composeWorldBatch = (): string =>
  godotSection(
    composeCore('world_batch.gd', ['accessors']).replace(
      '@VIEW_BYTES@',
      String(MAX_DECODED_VIEW_BYTES),
    ),
    'batch',
    'world batch in world_batch.gd',
  );

const composeGrade = (major: SdkMajor<'godot'>): string =>
  readSdkAdapterFile('godot', major, 'grade.gd').replace(
    '// @ashfox:grade-source',
    readSdkAdapterFile('godot', major, 'shaders/grade.glsl').replace(
      '// @ashfox:grade',
      gradeShader('vec3').replace(/^ +/gm, '\t'),
    ),
  );

const composeAdapterRuntime = (major: SdkMajor<'godot'>, adapterSrc: string): string =>
  [
    godotSection(adapterSrc, 'adapter-runtime', `adapter runtime in adapter_${major}.gd`),
    readSdkCoreFile('godot', 'grade.gd'),
    composeGrade(major),
  ].join('\n');

const composeWorldRuntime = (major: SdkMajor<'godot'>): string =>
  composeCore('manifest_and_stream.gd', [
    'ambience_math',
    'ambience',
    'runtime_nodes',
    'bat_sample',
    'world_handle',
    'world_materials',
    'world_chunks',
    'world_queries',
  ])
    .replace('# @ashfox:ambient-types', ambientClasses(major))
    .replace('# @ashfox:ambient-runtime', ambientRuntime(major))
    .replace('# @ashfox:resolved-water', resolvedWaterClass())
    .replace('# @ashfox:ssr', () => composeSsr(major))
    .replace('\t# @ashfox:water\n', readSdkCoreFile('godot', 'water.gd'))
    .replace('# @ashfox:camera-effect', composeAdapter(major, 'camera.gd', ['camera_params']))
    .replace('# @ashfox:spatial-player', readSdkAdapterFile('godot', major, 'ambience.gd'))
    .replace('\t# @ashfox:camera-view', readSdkCoreFile('godot', 'camera.gd'))
    .replace('# @ashfox:point-schedule', readSdkCoreFile('godot', 'point_schedule.gd'))
    .replace('\t# @ashfox:look', readSdkCoreFile('godot', 'look.gd'))
    .replace('\t# @ashfox:lighting', readSdkAdapterFile('godot', major, 'lighting.gd'))
    .replace(
      '\t# @ashfox:points',
      composeAdapter(major, 'points.gd', ['point_lights', 'point_rank', 'casters']),
    )
    .replace('# @ashfox:bat-limits', godotBatLimits)
    .replace('# @ashfox:life-models', readSdkCoreFile('godot', 'life_models.gd'))
    .replace('# @ashfox:tuning-consts', buildGodotRuntimeTuningConsts)
    .replace(
      '# @ashfox:surface-tables',
      [
        'const SURFACE_IDS := ' + JSON.stringify(surfaceIds),
        'const SURFACE_VARIATION := ' + JSON.stringify(surfaceVariation),
        'const SURFACE_CLIMATES := ' + JSON.stringify(WEATHERING_CLASSES),
      ].join('\n'),
    )
    .replace('# @ashfox:shaders', buildGodotShaderConsts(major))
    .replace('# @ashfox:world-batch', composeWorldBatch());

const composeGodotRuntime = (major: SdkMajor<'godot'>, adapterSrc: string): string => {
  const waterAtmoSrc = composeCore('water_and_atmo_math.gd', ['weather']);
  let runtime = composeWorldRuntime(major);
  runtime = injectRequiredMarker(
    runtime,
    '# @ashfox:adapter-runtime',
    composeAdapterRuntime(major, adapterSrc),
    'manifest_and_stream.gd',
  );
  runtime = injectRequiredMarker(
    runtime,
    '\t# @ashfox:water-grid',
    godotSection(waterAtmoSrc, 'water-grid', 'water grid in water_and_atmo_math.gd'),
    'manifest_and_stream.gd',
  );
  runtime = injectRequiredMarker(
    runtime,
    '\t# @ashfox:water-and-atmo',
    godotSection(waterAtmoSrc, 'water-and-atmo', 'water/atmo math in water_and_atmo_math.gd'),
    'manifest_and_stream.gd',
  );
  runtime = injectRequiredMarker(
    runtime,
    '\t# @ashfox:adapter-world',
    godotSection(adapterSrc, 'adapter-world', `adapter world in adapter_${major}.gd`),
    'manifest_and_stream.gd',
  );
  return injectRequiredMarker(
    runtime,
    '# @ashfox:world-wire',
    buildGodotWire(),
    'manifest_and_stream.gd',
  );
};

const composeGodotActor = (major: SdkMajor<'godot'>, adapterSrc: string): string =>
  injectRequiredMarker(
    injectRequiredMarker(
      composeCore('actor_core.gd', ['actor_collision']),
      '# @ashfox:offhand-ik',
      buildGodotOffhandIkConsts(),
      'actor_core.gd',
    ),
    '# @ashfox:adapter-actor',
    godotSection(adapterSrc, 'adapter-actor', `adapter actor in adapter_${major}.gd`),
    'actor_core.gd',
  );

const emitGodotSdk = (options?: SdkGenerationOptions): readonly GeneratedSdkFile[] => {
  const major = resolveSdkMajor('godot', options?.major);
  const manifestComment = options?.assetIds
    ? `# Manifest assets (${options.assetIds.length}): ${options.assetIds.join(', ')}\n`
    : '';
  const hookSchemaLines = emitGodotHookSchemas(options?.hookSchemas ?? [], {
    ...(options?.classPrefix ? { classPrefix: options.classPrefix } : {}),
  });
  const skyShader = readSdkAdapterFile('godot', major, 'shaders/ashfox_world_sky.gdshader');
  const waterShader = readSdkAdapterFile('godot', major, 'shaders/ashfox_world_water.gdshader')
    .replace('// @ashfox:tuning', waterDefines('godot'))
    .replace(
      '// @ashfox:fragment',
      readSdkAdapterFile('godot', major, 'shaders/water_fragment.glsl'),
    );
  const adapterSrc = readSdkAdapterFile('godot', major, `adapter_${major}.gd`);
  const runtimeRaw = composeGodotRuntime(
    major,
    injectRequiredMarker(
      adapterSrc,
      '# @ashfox:terrain',
      readSdkAdapterFile('godot', major, 'terrain.gd'),
      'adapter',
    ),
  );
  const hookSuffix = hookSchemaLines.length > 0 ? `${hookSchemaLines.join('\n')}\n` : '';
  const actorRaw = composeGodotActor(major, adapterSrc);
  return Object.freeze([
    Object.freeze({
      target: 'godot',
      fileName: 'ashfox_runtime.gd',
      content:
        manifestComment +
        runtimeRaw.replace(
          '# @ashfox:water-source',
          () => `const WATER_SHADER := ${JSON.stringify(waterShader)}`,
        ) +
        hookSuffix,
    }),
    Object.freeze({ target: 'godot', fileName: 'ashfox_actor.gd', content: actorRaw }),
    Object.freeze({
      target: 'godot',
      fileName: 'ashfox_world_water.gdshader',
      content: waterShader,
    }),
    Object.freeze({ target: 'godot', fileName: 'ashfox_world_sky.gdshader', content: skyShader }),
  ]);
};

export const GODOT_SDK_STRATEGY: SdkTargetStrategy = Object.freeze({
  target: 'godot',
  files: emitGodotSdk,
});
