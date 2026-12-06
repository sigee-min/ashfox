import {
  resolveSdkMajor,
  type GeneratedSdkFile,
  type SdkGenerationOptions,
  type SdkTargetStrategy,
} from '../contract';
import { readSdkLibraryFile } from '../library';
import { emitGodotHookSchemas } from './hookSchemas';
import {
  buildGodotRuntimeTuningConsts,
  buildGodotSkyDefines,
  buildGodotTerrainArrDefines,
  buildGodotWaterDefines,
} from './tuning';

const extractCrowdBase = (source: string): string => {
  const start = source.indexOf('// @ashfox:crowd-base-start');
  const end = source.indexOf('// @ashfox:crowd-base-end');
  if (start < 0 || end < 0 || end <= start) {
    throw new Error('Missing crowd base section markers in ashfox_crowd_skin.gdshader.');
  }
  const firstNl = source.indexOf('\n', start);
  return source.slice(firstNl + 1, end).trimEnd();
};

const emitGodotSdk = (options?: SdkGenerationOptions): readonly GeneratedSdkFile[] => {
  const major = resolveSdkMajor('godot', options?.major);
  const manifestComment = options?.manifest
    ? `# Manifest assets (${options.manifest.assets.length}): ${options.manifest.assets.map((a) => a.id).join(', ')}\n`
    : '';
  const hookSchemaLines = emitGodotHookSchemas(options?.hookSchemas ?? [], {
    ...(options?.classPrefix ? { classPrefix: options.classPrefix } : {}),
  });
  const skyShader = readSdkLibraryFile('godot', major, 'shaders/ashfox_world_sky.gdshader').replace(
    '// @ashfox:tuning',
    buildGodotSkyDefines(),
  );
  const waterShader = readSdkLibraryFile(
    'godot',
    major,
    'shaders/ashfox_world_water.gdshader',
  ).replace('// @ashfox:tuning', buildGodotWaterDefines());
  const terrainArrShader = readSdkLibraryFile(
    'godot',
    major,
    'shaders/ashfox_terrain_arr.gdshader',
  ).replace('// @ashfox:tuning', buildGodotTerrainArrDefines());
  const floraShader = readSdkLibraryFile('godot', major, 'shaders/ashfox_world_foliage.gdshader');
  const scatterShader = readSdkLibraryFile('godot', major, 'shaders/ashfox_world_scatter.gdshader');
  const crowdBase = extractCrowdBase(
    readSdkLibraryFile('godot', major, 'shaders/ashfox_crowd_skin.gdshader'),
  );
  const shaderConsts = [
    `const CROWD_SHADER_BASE := ${JSON.stringify(crowdBase)}`,
    `const ASHFOX_WORLD_FLORA_SHADER := ${JSON.stringify(floraShader)}`,
    `const ASHFOX_WORLD_SCATTER_SHADER := ${JSON.stringify(scatterShader)}`,
    `const ASHFOX_TERRAIN_ARRAY_SHADER := ${JSON.stringify(terrainArrShader)}`,
    'const ASHFOX_TERRAIN_POM_SHADER := ASHFOX_TERRAIN_ARRAY_SHADER',
  ].join('\n');
  const runtimeRaw = readSdkLibraryFile('godot', major, 'ashfox_runtime.gd')
    .replace('# @ashfox:tuning-consts', buildGodotRuntimeTuningConsts())
    .replace('# @ashfox:shaders', shaderConsts);
  const hookSuffix = hookSchemaLines.length > 0 ? `${hookSchemaLines.join('\n')}\n` : '';
  const actorRaw = readSdkLibraryFile('godot', major, 'ashfox_actor.gd');
  return Object.freeze([
    Object.freeze({
      target: 'godot',
      fileName: 'ashfox_runtime.gd',
      content: manifestComment + runtimeRaw + hookSuffix,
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
