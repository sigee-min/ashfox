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

const extractSection = (
  source: string,
  startMarker: string,
  endMarker: string,
  label: string,
): string => {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker);
  if (start < 0 || end < 0 || end <= start) {
    throw new Error(`Missing ${label} section markers.`);
  }
  const firstNl = source.indexOf('\n', start);
  return source.slice(firstNl + 1, end).trimEnd();
};

const extractCrowdBase = (source: string): string =>
  extractSection(
    source,
    '// @ashfox:crowd-base-start',
    '// @ashfox:crowd-base-end',
    'crowd base in ashfox_crowd_skin.gdshader',
  );

const buildGodotShaderConsts = (major: 'v4'): string => {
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
  return [
    `const CROWD_SHADER_BASE := ${JSON.stringify(crowdBase)}`,
    `const ASHFOX_WORLD_FLORA_SHADER := ${JSON.stringify(floraShader)}`,
    `const ASHFOX_WORLD_SCATTER_SHADER := ${JSON.stringify(scatterShader)}`,
    `const ASHFOX_TERRAIN_ARRAY_SHADER := ${JSON.stringify(terrainArrShader)}`,
    'const ASHFOX_TERRAIN_POM_SHADER := ASHFOX_TERRAIN_ARRAY_SHADER',
  ].join('\n');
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
  const worldBatch = extractSection(
    readSdkLibraryFile('godot', major, 'ashfox_world_batch.gd'),
    '# @ashfox:batch-start',
    '# @ashfox:batch-end',
    'world batch in ashfox_world_batch.gd',
  );
  const runtimeRaw = readSdkLibraryFile('godot', major, 'ashfox_runtime.gd')
    .replace('# @ashfox:tuning-consts', buildGodotRuntimeTuningConsts())
    .replace('# @ashfox:shaders', buildGodotShaderConsts(major))
    .replace('# @ashfox:world-batch', worldBatch);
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
