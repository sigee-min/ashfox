import { lightBakeBindings, waterDefines, wetnessDefines } from '../shaderDefines';
import { postDefines } from '../post';
import { nativeSurface, surfaceKernel, surfaceIds, surfaceVariation } from '../nativeSurface';
import { WEATHERING_CLASSES } from '../../../../library/sdk/spec/surface';
import { MAX_DECODED_VIEW_BYTES } from '../../export/targets/gltf/mesh/meshoptSpec';
import { ambientRuntime, ambientTypes } from './ambient';
import { foliageSampler } from '../../../../library/sdk/spec/foliage';
import type { SdkGenerationOptions } from '../contract';

interface LegacyGodotFile {
  readonly target: 'godot';
  readonly fileName: string;
  readonly content: string;
}

const resolveGodotMajor = (major?: string): 'v4' => {
  if (major === undefined || major === 'v4') return 'v4';
  throw new Error(
    `Unsupported major version "${major}" for SDK target "godot"; supported majors: v4.`,
  );
};
import { readSdkAdapterFile, readSdkCoreFile } from '../library';
import {
  discoverLookPhase2Inventory,
  renderGodotProducerRegistry,
} from '../temporalCamera/discovery';
import { emitGodotHookSchemas } from '../nativeHookSchemas';
import { POINT_SHADOW_FACE_COUNT } from '../../../../library/sdk/spec/pointShadows';
import {
  MAX_SHADOW_LIGHTS,
  buildFaceSamples,
  buildGodotOffhandIkConsts,
  buildGodotRuntimeTuningConsts,
  buildGodotTerrainArrDefines,
} from '../nativeTuning';
import {
  buildGodotWire,
  extractMarkedSection,
  injectRequiredMarker,
  injectRequiredMarkers,
  resolvedWaterClass,
} from '../worldWire';

const godotSection = (source: string, tag: string, label: string): string =>
  extractMarkedSection(source, `# @ashfox:${tag}-start`, `# @ashfox:${tag}-end`, label);

const buildBakeDefines = (): string =>
  [
    ['MAX_SHADOW_LIGHTS', String(MAX_SHADOW_LIGHTS)],
    ['MAX_SHADOW_FACES', String(MAX_SHADOW_LIGHTS * POINT_SHADOW_FACE_COUNT)],
    ['CUBE_FACES', String(POINT_SHADOW_FACE_COUNT)],
    ...lightBakeBindings('godot'),
  ]
    .map(([k, v]) => `#define ${k} ${v}`)
    .join('\n');

const replaceOnce = (
  source: string,
  pattern: RegExp,
  replacement: string,
  label: string,
): string => {
  const matches = source.match(
    new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`),
  );
  if (!matches || matches.length !== 1) {
    throw new Error(
      `Expected exactly 1 ${label} in ashfox_terrain_arr.gdshader, found ${matches?.length ?? 0}`,
    );
  }
  return source.replace(pattern, replacement);
};

const buildGodotShaderConsts = (major: 'v4'): string => {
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
  const terrainArrMidShader = replaceOnce(
    terrainArrShader,
    /\tfloat out_frag_depth = FRAGCOORD\.z;[\s\S]*?\tDEPTH = out_frag_depth;/u,
    '\t// Mid-field early-Z variant: keeps POM + self-shadowing with zero DEPTH write.',
    'terrain DEPTH write block',
  );
  const terrainArrFarShader = replaceOnce(
    terrainArrMidShader,
    /\tif \(pom_steps > 0 && dist < pom_fade_end\) \{[\s\S]*?\n\t\}\n\t\/\/ Mid-field early-Z variant:/u,
    '\t// Far-field early-Z variant: zero POM displacement and zero DEPTH write.',
    'terrain POM march block',
  );
  const wetDefines = wetnessDefines('godot');
  const floraShader = readSdkAdapterFile('godot', major, 'shaders/ashfox_world_foliage.gdshader')
    .replace('// @ashfox:foliage', foliageSampler('godot'))
    .replace('// @ashfox:tuning', wetDefines);
  const scatterShader =
    readSdkAdapterFile('godot', major, 'shaders/ashfox_world_scatter.gdshader')
      .replace('// @ashfox:tuning', wetDefines + '\n' + bake)
      .replace('// @ashfox:surface-host', surfaceKernel(terrainArrShader) + '\n' + host) + direct;
  const crowdBase = extractMarkedSection(
    readSdkAdapterFile('godot', major, 'shaders/ashfox_crowd_skin.gdshader'),
    '// @ashfox:crowd-base-start',
    '// @ashfox:crowd-base-end',
    'crowd base in ashfox_crowd_skin.gdshader',
  ).replace('// @ashfox:tuning', wetDefines);
  return [
    ambientTypes(major, bake),
    `const POINT_DEPTH := ${JSON.stringify(readSdkAdapterFile('godot', major, 'shaders/point_depth.gdshader'))}`,
    `const CROWD_SHADER_BASE := ${JSON.stringify(crowdBase)}`,
    `const ASHFOX_WORLD_FLORA_SHADER := ${JSON.stringify(floraShader)}`,
    `const ASHFOX_WORLD_SCATTER_SHADER := ${JSON.stringify(scatterShader)}`,
    `const ASHFOX_TERRAIN_ARRAY_SHADER := ${JSON.stringify(terrainArrShader)}`,
    `const ASHFOX_TERRAIN_ARRAY_MID_SHADER := ${JSON.stringify(terrainArrMidShader)}`,
    `const ASHFOX_TERRAIN_ARRAY_FAR_SHADER := ${JSON.stringify(terrainArrFarShader)}`,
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

const composeWorldRuntime = (major: 'v4'): string =>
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
    .replace('# @ashfox:ambient-types', readSdkCoreFile('godot', 'particle_budget.gd'))
    .replace('# @ashfox:ambient-runtime', ambientRuntime(major))
    .replace('# @ashfox:resolved-water', resolvedWaterClass())
    .replace('\t# @ashfox:water\n', readSdkCoreFile('godot', 'water.gd'))
    .replace('# @ashfox:spatial-player', readSdkAdapterFile('godot', major, 'ambience.gd'))
    .replace('# @ashfox:point-schedule', readSdkCoreFile('godot', 'point_schedule.gd'))
    .replace('\t# @ashfox:look', readSdkCoreFile('godot', 'look.gd'))
    .replace('\t# @ashfox:lighting', readSdkAdapterFile('godot', major, 'lighting.gd'))
    .replace(
      '\t# @ashfox:points',
      composeCore(
        'points.gd',
        ['point_lights', 'point_rank', 'casters'],
        readSdkAdapterFile('godot', major, 'points.gd'),
      ),
    )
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
    .replace(
      '# @ashfox:world-batch',
      godotSection(
        composeCore('world_batch.gd', ['accessors']).replace(
          '@VIEW_BYTES@',
          String(MAX_DECODED_VIEW_BYTES),
        ),
        'batch',
        'world batch in world_batch.gd',
      ) +
        '\n\n' +
        readSdkCoreFile('godot', 'world_chunk_import.gd').trimEnd(),
    );

const composeGodotRuntime = (major: 'v4', adapterSrc: string): string => {
  const waterAtmoSrc = composeCore('water_and_atmo_math.gd', ['weather']);
  return injectRequiredMarkers(composeWorldRuntime(major), 'manifest_and_stream.gd', [
    [
      '# @ashfox:adapter-runtime',
      godotSection(adapterSrc, 'adapter-runtime', `adapter runtime in adapter_${major}.gd`),
    ],
    [
      '\t# @ashfox:water-grid',
      godotSection(waterAtmoSrc, 'water-grid', 'water grid in water_and_atmo_math.gd'),
    ],
    [
      '\t# @ashfox:water-and-atmo',
      godotSection(waterAtmoSrc, 'water-and-atmo', 'water/atmo math in water_and_atmo_math.gd'),
    ],
    [
      '\t# @ashfox:adapter-world',
      godotSection(adapterSrc, 'adapter-world', `adapter world in adapter_${major}.gd`),
    ],
    ['# @ashfox:world-wire', buildGodotWire()],
  ]);
};

const composeGodotActor = (major: 'v4', adapterSrc: string): string =>
  injectRequiredMarkers(composeCore('actor_core.gd', ['actor_collision']), 'actor_core.gd', [
    ['# @ashfox:offhand-ik', buildGodotOffhandIkConsts()],
    [
      '# @ashfox:adapter-actor',
      godotSection(adapterSrc, 'adapter-actor', `adapter actor in adapter_${major}.gd`),
    ],
  ]);

export const emitGodotSdk = (options?: SdkGenerationOptions): readonly LegacyGodotFile[] => {
  const major = resolveGodotMajor(options?.major);
  const manifestComment = options?.assetIds
    ? `# Manifest assets (${options.assetIds.length}): ${options.assetIds.join(', ')}\n`
    : '';
  const hookSchemaLines = emitGodotHookSchemas(options?.hookSchemas ?? [], {
    ...(options?.classPrefix ? { classPrefix: options.classPrefix } : {}),
  });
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
  const postShader = readSdkAdapterFile('godot', major, 'shaders/post.gdshader').replace(
    '// @ashfox:post-defines',
    postDefines('godot'),
  );
  const actorRaw = composeGodotActor(major, adapterSrc);
  const postCore = readSdkCoreFile('godot', 'post.gd').trimEnd();
  const inventory = discoverLookPhase2Inventory('godot', major);
  const p2Registry = renderGodotProducerRegistry(inventory);
  const p2CoreFiles = inventory.producers.flatMap((p) =>
    p.core.map((file) =>
      Object.freeze({
        target: 'godot' as const,
        fileName: `ashfox_${file.module}_${file.relativePath.replace(/\//gu, '_')}`,
        content: file.content,
      }),
    ),
  );
  const p2ShaderFiles = inventory.producers.flatMap((p) =>
    p.shaders
      .filter((file) => file.relativePath.endsWith('.gdshader'))
      .map((file) =>
        Object.freeze({
          target: 'godot' as const,
          fileName: `ashfox_${file.module}_${file.relativePath.replace(/\//gu, '_')}`,
          content: file.content,
        }),
      ),
  );
  return Object.freeze([
    Object.freeze({
      target: 'godot',
      fileName: 'ashfox_runtime.gd',
      content:
        manifestComment +
        runtimeRaw.replace(
          '# @ashfox:water-source',
          () =>
            `const WATER_SHADER := ${JSON.stringify(waterShader)}\nconst ASHFOX_POST_SHADER := ${JSON.stringify(postShader)}\n${p2Registry}`,
        ) +
        '\n' +
        postCore +
        '\n' +
        hookSuffix,
    }),
    Object.freeze({ target: 'godot', fileName: 'ashfox_actor.gd', content: actorRaw }),
    Object.freeze({
      target: 'godot',
      fileName: 'ashfox_world_water.gdshader',
      content: waterShader,
    }),
    Object.freeze({
      target: 'godot',
      fileName: 'ashfox_post.gdshader',
      content: postShader,
    }),
    ...p2CoreFiles,
    ...p2ShaderFiles,
  ]);
};
