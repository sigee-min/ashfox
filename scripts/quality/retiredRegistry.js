'use strict';

// Shared registry of retired files, tokens and syntax for zeroLegacy.js and retiredTerms.mjs.
const RETIRED_FILES = Object.freeze([
  ...[
    'worldBridge.ts',
    'worldBridgeArch.ts',
    'worldBridgePart.ts',
    'worldPlinth.ts',
    'worldSettleMesh.ts',
    'worldArchMesh.ts',
    'worldFeatures.ts',
    'worldOverhangs.ts',
    'worldSubMesh.ts',
    'worldSubProps.ts',
    'worldPropShell.ts',
    'worldPropSprigs.ts',
    'worldArchSynth.ts',
    'worldFloraPaint.ts',
    'worldFloraGround.ts',
    'worldFloraTall.ts',
    'worldFloraPixels.ts',
    'worldFloraBlooms.ts',
    'worldLeafDetail.ts',
    'worldLeafMesh.ts',
    'worldShootTex.ts',
    'worldPropTrees.ts',
    'worldPropLod2.ts',
    // #344: procedural tree solid/crown generators, replaced by the catalog `worldTreeStamp.ts`.
    'worldTreeBlocks.ts',
    'worldTreeCrowns.ts',
    // #376: procedural boulder/log/shrub and fort stampers, replaced by `.ashfox` block structures.
    'worldNaturalProps.ts',
    'worldPropShapes.ts',
    'worldArchFort.ts',
    // #373: hardcoded TS voxel-prop builders, replaced by compiled `.ashfox` models via `worldModelProp.ts`.
    'worldPoiProps.ts',
    'worldVillageProps.ts',
    'worldModernProps.ts',
    'worldAlleyProps.ts',
    'worldCraftProps.ts',
    'worldYardProps.ts',
    'worldPropKit.ts',
    'worldPropVoxels.ts',
    'worldPropGrid.ts',
  ].map((name) => `packages/engine-core/src/export/targets/gltf/world/${name}`),
  'packages/engine-core/src/compiler/structure/interior/compoundChild.ts',
  'packages/engine-core/src/compiler/structure/ops/compound.ts',
  // #376: procedural bridge voxels, replaced by the `bridge_<style>` kit stamps (`bridgeKit.ts`).
  'packages/engine-core/src/compiler/world/bridgeBlocks.ts',
  'packages/engine-core/src/compiler/world/village/perimeter.ts',
  // #1182: imperative world soundscape replaced by declarative `std/core/ambience/presets` & `ambience`.
  'packages/engine-core/src/compiler/world/village/soundscape.ts',
  'packages/engine-core/src/compiler/world/village/synthesis.ts',
  'packages/engine-core/src/textures/procedural/leafTile.ts',
  'packages/engine-core/src/textures/procedural/worldAtlasLip.ts',
  'packages/engine-core/src/textures/procedural/shootAtlas.ts',
  'packages/engine-core/src/textures/procedural/shootDilation.ts',
  ...[
    'sceneMaterials.ts',
    'structureRender.ts',
    'vfxRender.ts',
    'msftLod.ts',
    'webglSoftware.ts',
    'worldPost.ts',
    'worldWater.ts',
    'worldWaterPom.ts',
    'worldAtmo.ts',
  ].map((name) => `packages/render-core/src/${name}`),
  ...['msftLod.js', 'lod.js', 'cache.js', 'sharedTextures.js'].map(
    (name) => `scripts/landing/viewer/${name}`,
  ),
  'packages/library/sdk/three/core/worldSunShafts.ts',
  'packages/library/std/structure/furnish/lighting.ashfox',
  'packages/library/std/structure/furnish/seating.ashfox',
  'packages/library/std/structure/furnish/storage.ashfox',
  'packages/library/std/structure/interior/tavern.ashfox',
  'packages/library/std/structure/interior/workshop.ashfox',
  'packages/library/std/vfx/weapon/tracer.ashfox',
  // #357: flat Three.js v185 runtime and legacy tuning generator replaced by three/core + adapters/v185.
  'packages/library/sdk/three/v185',
  'packages/engine-core/src/sdk/three/tuning.ts',
  // #358: flat Godot v4 and Unity v6 runtimes replaced by {godot,unity}/core + adapters/{v4,v6}.
  'packages/library/sdk/godot/v4',
  'packages/library/sdk/unity/v6',
]);

const GLOBAL_LEGACY_TOKENS = Object.freeze([
  // #695: studio views consume the shared resolved look.
  'createGradientTexture',
  'NeutralToneMapping',
  'ViewportEnvironmentId',
  'createStudioEnvironmentMap',
  'createTwilightSkyTexture',
  'addViewportLighting',
  'STUDIO_LIGHTING_PROFILE',
  'STRUCTURE_LIGHTING_PROFILES',
  'worldAtmosphereRecord',
  // #1180: resolved camera is the sole post exposure authority.
  'setSkyExposure',
  'applyFilmicToneMapping',
  'computeExposureFromEv',
  'acesExposure',
  'AcesExposureDelta',
  'STAGED_UNITY_POST_EXPOSURE',
  // #374 compiled world life models
  'LIFE_BODIES',
  'buildLifeBody',
  'SEDAN_BOXES',
  'TAXI_BOXES',
  'VAN_BOXES',
  'VEHICLE_BODIES',
  'WHEEL_PAIR',
  'lifeBirdVertex',
  'lifeBirdFragment',
  // glTF / world / foliage / Z3 retired tokens
  'MSFT_lod',
  'MSFT_screencoverage',
  'KHR_materials_ior',
  'fastSoftware',
  'ASHFOX_NO_POM',
  'LIP_INDICES',
  'isLipLayer',
  'prop_bark_top',
  'prop_leaf_birch',
  'prop_leaf_needle',
  'prop_leaf_frond',
  'emitRecessedHedgeCoreFace',
  'grass_lip',
  'moss_lip',
  'snow_lip',
  'computeCellHullUv',
  'computeCellQuadUv',
  'floraCellQuad',
  'BLOOM_PIXEL_SPRITES',
  'FOLIAGE_PIXEL_SPRITES',
  'PixelSprite16',
  'ROAD_BLOCK_PALETTES',
  'synthBuildings',
  'WorldCompiledSynthBuilding',
  'WorldSynthArchetype',
  'drawArchBlade',
  'drawTaperedStroke',
  'drawLeafBlade',
  'drawFernFrond',
  'drawBlossom',
  'paintFallenLog',
  'paintMossyBoulder',
  'fallen_log',
  'mossy_boulder',
  'SUB_SLOTS',
  'emitTaperedBranch',
  'emitArchingShoot',
  'emitDualWoundShootQuad',
  'emitCrossedBoughFans',
  'buildSpeciesFoliageMeshes',
  'buildShootAtlasPngs',
  'shootQuadrantUvRect',
  'CHUNK_SHOOT_TEXTURE_INDICES',
  'shoot_base',
  'shoot_mr',
  'shoot_normal',
  // #344 procedural world tree generators (catalog `worldTreeStamp.ts` is the one tree stamper)
  'stampWorldTreeBlocks',
  'stampOakSolid',
  'stampBirchSolid',
  'stampConiferSolid',
  'stampPalmSolid',
  'stampDeadSolid',
  'stampFruitSolid',
  'stampOakLeaves',
  'stampBirchLeaves',
  'stampConiferLeaves',
  'stampPalmLeaves',
  'stampFruitLeaves',
  'stampShrubOrHedgeLeaves',
  'TREE_CHUNK_MARGIN_M',
  'OakPlan',
  // #373: procedural TS voxel-prop builder symbols replaced by `compileModelToPropBundle`.
  'buildProceduralPropBundle',
  'buildWorldPropGrid',
  'PROP_BUILDERS',
  'meshVoxelGrid',
  'VoxelGrid',
  'PropBox',
  // #542 pass-local lamp spacing (village `fixtureSpacing.ts` is the one fixture-spacing authority)
  'MIN_LAMP_SPACING_M',
  'crowdsLamp',
  'spacedLampPoses',
  'LAMP_REACH_M',
  'STREET_LAMPS',
  'isLit',
  // #345 village tree aliases (dressing plants catalog species ids) and the micro-voxel street tree
  'assetAliases',
  'oak_tree',
  'grand_oak_tree',
  'pine_tree',
  'birch_tree',
  'apple_tree',
  'pear_tree',
  'grand_linden_tree',
  'buildStreetTreeGrate',
  'street_tree_grate',
  // #376 procedural natural props, forts and bridges (now imported `.ashfox` block structures)
  'stampFortTowerOrGate',
  'fortVoxelFootprint',
  'buildBridgeVoxelBlocks',
  'stampFallenLogSolid',
  'stampBoulderSolid',
  'classifyPropAsset',
  'berry_shrub',
  'village_hedge',
  'basalt_boulder',
  // Retired stamp symbol and row readers
  'stampMapping',
  'stampRows',
  'readStampPixels',
  'readStampRows',
  'readStampMappings',
  'validateStampSymbols',
  'buildStampCells',
  'MAX_STAMP_PIXELS',
  // #01-#90 DSL, core, exporter, SDK, viewer & site hard-cut tokens
  'parseTopPlaceStmt',
  'parsePlacementStmt',
  'glass_color',
  'TavernBar',
  'HearthDining',
  'SmithyBay',
  'AlchemyStation',
  'BenchRow',
  'FeastTable',
  'HearthBench',
  'ChestRack',
  'PantryShelf',
  'CryptChamber',
  'BossVault',
  'CornerHall',
  'CrossHall',
  'BossGate',
  'world_foliage_mask',
  'leaf_core',
  'baseColorPngBase64',
  'metallicRoughnessPngBase64',
  'normalPngBase64',
  'pbrChannel',
  'atlasMode',
  'LEGACY_MARKER',
  'STRUCTURE_SHELL_MESH_RE',
  'decodeBase64Glb',
  'prepareAshfoxScene',
  'preserveIndividualFiles',
  'buildIndividualArtifacts',
  'fallbackQuatDecimate',
  'writeSpecimenCardSvg',
  'SPECIMEN_PALETTES',
  'specimenShape',
  'applyInitialLod0',
  'LOD_TIER_RE',
  'UNDERSCORE_VARIANT_RE',
  'GROUP_MARKERS',
  'variantFromPathSegments',
  'IsUnderNamedSuffix',
  'modal_plate',
  'aero_whoosh',
  'impulse_burst',
  'compound_place',
  'injectDamageStateBlock',
  'extractWorldVistaMeta',
  'data-thumb-vista',
  'previewHref',
  'FALLBACK_PALETTE',
  'renderTranslationNotice',
  'round_rect',
  'chamfer_box',
  'readPaletteMap',
  'FireBottle',
  'PipeBomb',
  'BileFlask',
  'BulletTracer',
  'TracerCrimson',
  'HordeSpawnZone',
  'SaferoomZone',
  'RescueBeacon',
  'CuirassSkeleton',
  'ShieldSkeleton',
  'KiteShield',
  'FairyWings',
  'EagleFaceDesign',
  'FoxFaceDesign',
  'GoblinFaceDesign',
  'KnightFaceDesign',
  'SlimeFaceDesign',
  'ThemePalette',
  'ThemePbr',
  'ThemeVfx',
  'FrostPalette',
  'StormPalette',
  'ArcanePalette',
  'CastleStone',
  'MeadowWater',
  'AssetSlotDecl',
  'AssetAtlasDecl',
  // #687: compiler-only world light tables and the `clear_day` preset, replaced by the std
  // `std/core/look/presets` designs resolved into `ResolvedLook` (`compiler/world/atmoLook.ts`).
  'WORLD_LIGHT_PRESETS',
  'WORLD_ATMOSPHERE_PRESETS',
  'ATMOSPHERE_DEFAULTS',
  'clear_day',
  // #1174: TS water optical preset table replaced by `std/core/water/presets` + `ResolvedWater`.
  'WATER_OPTICAL_PRESETS',
  'WaterOpticalPreset',
  'WaterOpticalPresetId',
  // #1182: imperative settlement soundZones replaced by declarative `std/core/ambience/presets` & manifest `ambience`.
  'soundZones',
  'collectSoundZones',
  'WorldSoundZone',
  'WorldSoundLayer',
  'WorldSoundCue',
  'WorldStageLevels',
  // #1394 replaces the delimited layer grammar with typed ambience records.
  ...['parseRadiusPair', 'parseWeatherPair', 'parseInterval', 'parseLayer'],
]);

const GLOBAL_LEGACY_TOKEN_RE = new RegExp(`\\b(?:${GLOBAL_LEGACY_TOKENS.join('|')})\\b`, 'g');
const THREE_POST_LEGACY_RE = /\b(?:EffectComposer|GTAOPass|UnrealBloomPass)\b/g;
const UNITY_PROPBLOCK_RE = /\b(?:SetPropertyBlock|GetPropertyBlock)\b/g;

const RETIRED_AUTHORED_CONTRACT_TERMS = Object.freeze([
  /\bminecraft-model\b/iu,
  /\bIntent Program\b/u,
  /\bintent-program(?:-v1)?\b/u,
  /\bintentProgram\b/u,
  /\bmodel-v\d+\b/iu,
  /\bsemantic candidate\b/iu,
  /\bsemantic[ _-]+(?:intent|profile|readiness)\b/iu,
  /\bauthoring[ _-]+(?:profile|invariant|readiness)\b/iu,
  /\b(?:AuthoringProfile|authoringProfile)\b/u,
  /\b(?:invalid[._-](?:intent|authoring(?:[._-](?:profile|invariant))?)|pending[._-]source)\b/iu,
  /(?:project|compiler)\/program\/(?:semantic|profile|review|design)\b/iu,
  /\breadiness\/(?:intent|authoring)\b/iu,
  /\bVisual Form Plan\b/iu,
  /project\/program\/design/iu,
  /compiler\/program\/design/iu,
  /\bAuthoredDesignProgram\b/u,
  /\bauthoredDesignProgram\b/u,
  /\bAuthoredDesign\b/u,
  /\bauthoredDesign\b/u,
  /authored\.design/iu,
  /authored-design/iu,
  /authored visual design/iu,
  /authored-visual-design/iu,
  /\bAuthoredModel(?:Source)?\b/u,
  /\bauthoredModel(?:Source)?\b/u,
  /\bauthored model source\b/iu,
  /\bauthored-model\b/iu,
  /\bexplicit-model-source\b/iu,
  /\bauthored\.model\.replace\b/iu,
  /\breplace-authored-model\b/iu,
  /(?:project|compiler)\/program\/model\b/iu,
  /\bmask-ref\b/iu,
  /\b(?:FillRectShadeLike|FillShadeDirection|FILL_SHADE_DIRECTIONS|fillShade|textureFillShade|pixelRectShade|deterministicPixelNoise|stableTextureSeed|pixelTonePalette)\b/iu,
  /\b(?:support host|body relationships|focal meaning|face host|idle mode)\b/iu,
  /\b(?:let ashfox|ashfox) derive (?:ids|pivots|uvs|texture pixels)\b/iu,
]);

const RETIRED_CAPTURE_MODE_TERMS = Object.freeze([
  /\benvironment\s*(?:\?\s*)?[:=]\s*['"]?(?:studio|day|evening|night)\b/u,
  /\b(?:day\s*:\s*['"]sunlit_voxel|evening\s*:\s*['"]golden_hour|night\s*:\s*['"]moonlit_lantern)['"]/u,
  /\bViewOptions(?:\.environment|\[['"]environment['"]\])/u,
  /\b(?:createResultPng|createAnimatedGif|renderAnimatedGif|resultCaptureFile)\b/u,
  /\bkind\s*[:=]\s*['"](?:result|animation|history)['"]/iu,
  /\b(?:result|animation|history)[ _-]+capture\b/iu,
  /\bcapture[ _-]+(?:result|animation|history)\b/iu,
]);

/** Enforced across ALL domains (model, sprite, sound, structure, vfx, world) and ALL docs. */
const RETIRED_UNIVERSAL_STATEMENT_SYNTAX = Object.freeze([
  /\bpixels\s*=\s*"/u,
  /\blayers\s*:\s*string\s*=\s*"[^"]*:/u,
  /(^|\n)[ \t]*use\s*\{/u,
  /(^|\n)[ \t]*usage\s*=/u,
  /(^|\n)[ \t]*symmetry\s*=/u,
  /\bsampling\s*=(?!=)/iu,
  /\btranslate\s*=(?!=)/iu,
  /\bstatic\s+scale\s*=(?!=)/iu,
  /(^|\n)[ \t]*animation\s+[A-Za-z_$][A-Za-z0-9_$-]*\s*\{/u,
  /(^|\n)[ \t]*furnish\s+[A-Za-z_$][A-Za-z0-9_$-]*\s*\{/u,
  /\bfn\s+[A-Za-z_$][A-Za-z0-9_$-]*\s*\(/iu,
  /(^|\n)[ \t]*macro\s+[A-Za-z_$][A-Za-z0-9_$-]*\s*\(/u,
  /(^|\n)[ \t]*call\s+[A-Za-z_$][A-Za-z0-9_$-]*\s*\(/u,
  /(^|\n)[ \t]*(?:class|trait|mixin)\s+[A-Za-z_$][A-Za-z0-9_$-]*/u,
  /(^|\n)[ \t]*extends\s+[A-Za-z_$][A-Za-z0-9_$-]*/u,
  /\bbox-uv\s*=(?!=)/iu,
  /\buv-offset\s*=(?!=)/iu,
  /\buv-origin\s*=(?!=)/iu,
  /(^|\n)[ \t]*uv\s*=(?!=)/iu,
  /(^|\n)[ \t]*grain\s+clustered\s*\{[^}]*\b(?:scale|density|phase)\s*=(?!=)/isu,
  /(^|\n)[ \t]*continuity\s*=(?!=)/iu,
  /(^|\n)[ \t]*(?:pixel|rect)\s*\(/u,
  /(^|\n)[ \t]*(?:annotate|assert)\b/iu,
  // #1179: preview-level fov moved to a nested camera block.
  /\bpreview(?:\s+[A-Za-z_$][A-Za-z0-9_$-]*)?\s*\{[^{}]*\bfov\s*=(?!=)/u,
  // #687: world `atmosphere { preset = ... }`, replaced by `look { preset = ... }`.
  /(^|\n)[ \t]*atmosphere\s*\{/u,
]);

/** Enforced on model `.ashfox` units and model fenced code blocks (other domains legitimately own these keywords). */
const RETIRED_MODEL_ONLY_STATEMENT_SYNTAX = Object.freeze([
  /(^|\n)[ \t]*scale\s*=(?!=)(?![^\n]*tx\b)/iu,
  /\brotate\s*=(?!=)/iu,
  /(^|\n)[ \t]*alpha\s*=(?!=)/iu,
  /(^|\n)[ \t]*mask(?:[ \t]+[A-Za-z_$][A-Za-z0-9_$-]*|[ \t]*=(?![ \t]*\[))/u,
  /(^|\n)[ \t]*shade\s*\{/iu,
  /(^|\n)[ \t]*amount\s*=(?!=)/iu,
  /(^|\n)[ \t]*colors\s*=/iu,
  /(^|\n)[ \t]*roughness\s*=(?!=)(?![ \t]*[0-9.])/iu,
  /\b(?:direction|cluster)\s*=(?!=)/iu,
  /(^|\n)[ \t]*(?:shadow|base|light)\s*=\s*#[0-9a-f]{6}\s*;/iu,
]);

const stripHostLanguageCodeBlocks = (source) =>
  source.replace(
    /```(?:ts|typescript|js|javascript|csharp|cs|gdscript|gd|json|sh|bash)\r?\n[\s\S]*?```/gu,
    '',
  );

const isNonModelAshfoxSource = (source) =>
  /^ashfox 1(?:\s|\/\/[^\n]*(?:\n|$))+(?:sprite|sound|structure|vfx|world)\b/u.test(
    source.trim(),
  ) ||
  (/^ashfox 1\s+module\b/u.test(source.trim()) &&
    /\bexport\s+(?:mask|material|tile|stamp|prefab|voice|seq|palette|element|emitter|recipe)\b/u.test(
      source,
    ));

const extractModelStatementScope = (file, source) => {
  const withoutHostCode = stripHostLanguageCodeBlocks(source);
  if (file.endsWith('.ashfox')) return isNonModelAshfoxSource(source) ? '' : withoutHostCode;
  if (/[/\\](?:language|guides)[/\\](?:structures|sprites|sounds|vfx|worlds)\.md$/u.test(file)) {
    return '';
  }
  return withoutHostCode.replace(/```(?:text|ashfox)?\n(ashfox 1[\s\S]*?)```/gu, (block, body) =>
    isNonModelAshfoxSource(body) ? '' : block,
  );
};

const scanRetiredContractViolations = (file, source) => {
  const findings = [];
  for (const term of RETIRED_AUTHORED_CONTRACT_TERMS) {
    if (term.test(source)) {
      findings.push({
        kind: 'retired-contract',
        file,
        message: 'retired authored contract term',
      });
    }
  }
  for (const term of RETIRED_CAPTURE_MODE_TERMS) {
    if (term.test(source)) {
      findings.push({
        kind: 'retired-capture',
        file,
        message: 'retired capture mode term',
      });
    }
  }
  if (!/\.(?:ashfox|md|html|json)$/u.test(file)) return findings;
  const universalScope = stripHostLanguageCodeBlocks(source);
  for (const term of RETIRED_UNIVERSAL_STATEMENT_SYNTAX) {
    if (term.test(universalScope)) {
      findings.push({
        kind: 'retired-syntax',
        file,
        message: 'retired authored statement syntax',
      });
    }
  }
  const modelScope = extractModelStatementScope(file, source);
  if (modelScope) {
    for (const term of RETIRED_MODEL_ONLY_STATEMENT_SYNTAX) {
      if (term.test(modelScope)) {
        findings.push({
          kind: 'retired-syntax',
          file,
          message: 'retired model authored statement syntax',
        });
      }
    }
  }
  return findings;
};

module.exports = Object.freeze({
  GLOBAL_LEGACY_TOKEN_RE,
  RETIRED_AUTHORED_CONTRACT_TERMS,
  RETIRED_CAPTURE_MODE_TERMS,
  RETIRED_FILES,
  THREE_POST_LEGACY_RE,
  UNITY_PROPBLOCK_RE,
  scanRetiredContractViolations,
});
