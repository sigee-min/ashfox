import {
  resolveSdkMajor,
  type GeneratedSdkFile,
  type SdkGenerationOptions,
  type SdkMajor,
  type SdkTargetStrategy,
} from '../contract';
import { readSdkLibraryFile } from '../library';
import { emitUnityHookSchemas } from './hookSchemas';
import {
  buildUnityPomHlslDefines,
  buildUnityRuntimeTuningBlock,
  buildUnitySkyHlslDefines,
  buildUnityWaterHlslDefines,
} from './tuning';
import { buildUnityWorldWire } from './worldWire';
import { extractMarkedSection, injectRequiredMarker } from '../worldWire';

const unityFile = (fileName: string, content: string): GeneratedSdkFile =>
  Object.freeze({ target: 'unity', fileName, content });

const injectMarker = (source: string, marker: string, insertion: string): string =>
  source.replace(marker, insertion);

const applyNamespaceAndBanner = (source: string, ns: string, banner: string): string => {
  const renamed =
    ns === 'Ashfox.Runtime'
      ? source
      : source.replace('namespace Ashfox.Runtime', `namespace ${ns}`);
  return banner + renamed;
};

const emitUnityShaders = (major: SdkMajor<'unity'>) => {
  const crowdShader = readSdkLibraryFile('unity', major, 'shaders/AshfoxCrowdSkin.shader');
  const terrainArrayRaw = readSdkLibraryFile(
    'unity',
    major,
    'shaders/AshfoxWorldTerrainArray.shader',
  );
  const terrainArrayShader = injectMarker(
    terrainArrayRaw,
    '            // @ashfox:tuning',
    buildUnityPomHlslDefines(),
  );
  const skyShader = injectMarker(
    readSdkLibraryFile('unity', major, 'shaders/AshfoxWorldSky.shader'),
    '            // @ashfox:tuning',
    buildUnitySkyHlslDefines(),
  );
  const waterShader = injectMarker(
    readSdkLibraryFile('unity', major, 'shaders/AshfoxWorldWater.shader'),
    '            // @ashfox:tuning',
    buildUnityWaterHlslDefines(),
  );
  return { crowdShader, terrainArrayShader, skyShader, waterShader };
};

const emitUnitySdk = (options?: SdkGenerationOptions): readonly GeneratedSdkFile[] => {
  const major: SdkMajor<'unity'> = resolveSdkMajor('unity', options?.major);
  const ns = options?.namespace ?? 'Ashfox.Runtime';
  const manifestNote = options?.manifest
    ? `// Manifest assets (${options.manifest.assets.length}): ${options.manifest.assets.map((a) => a.id).join(', ')}\n`
    : '';
  const hookSchemaLines = emitUnityHookSchemas(options?.hookSchemas ?? [], {
    namespace: options?.hookNamespace ?? 'Ashfox.Hooks',
    ...(options?.classPrefix ? { classPrefix: options.classPrefix } : {}),
  });
  const shaders = emitUnityShaders(major);
  const worldBatch = extractMarkedSection(
    readSdkLibraryFile('unity', major, 'AshfoxWorldBatch.cs'),
    '// @ashfox:batch-start',
    '// @ashfox:batch-end',
    'batch in AshfoxWorldBatch.cs',
  );
  const runtimeRaw = readSdkLibraryFile('unity', major, 'AshfoxRuntime.cs');
  const runtimeCs =
    applyNamespaceAndBanner(
      injectRequiredMarker(
        injectMarker(
          injectMarker(
            runtimeRaw,
            '    // @ashfox:tuning-types',
            buildUnityRuntimeTuningBlock(shaders.crowdShader, shaders.terrainArrayShader),
          ),
          '    // @ashfox:world-batch',
          worldBatch,
        ),
        '    // @ashfox:world-wire',
        buildUnityWorldWire(major),
        'AshfoxRuntime.cs',
      ),
      ns,
      manifestNote,
    ) + (hookSchemaLines.length > 0 ? `${hookSchemaLines.join('\n')}\n` : '');
  const actorCs = applyNamespaceAndBanner(
    readSdkLibraryFile('unity', major, 'AshfoxAssetActor.cs'),
    ns,
    '',
  );
  return Object.freeze([
    unityFile('AshfoxRuntime.cs', runtimeCs),
    unityFile('AshfoxAssetActor.cs', actorCs),
    unityFile('AshfoxWorldWater.shader', shaders.waterShader),
    unityFile('AshfoxWorldSky.shader', shaders.skyShader),
    unityFile(
      'AshfoxWorldFoliageMask.shader',
      readSdkLibraryFile('unity', major, 'shaders/AshfoxWorldFoliageMask.shader'),
    ),
    unityFile(
      'AshfoxWorldLeafBlock.shader',
      readSdkLibraryFile('unity', major, 'shaders/AshfoxWorldLeafBlock.shader'),
    ),
  ]);
};

export const UNITY_SDK_STRATEGY: SdkTargetStrategy = Object.freeze({
  target: 'unity',
  files: emitUnitySdk,
});
