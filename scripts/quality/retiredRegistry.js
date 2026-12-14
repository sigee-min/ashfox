'use strict';

// Shared registry of retired files, tokens and syntax for source and published HTML checks.
const RETIRED_FILES = require('../config/development-manifest.json').architecture.tombstones;

const GLOBAL_LEGACY_TOKENS = Object.freeze([
  'inferArchFromGridStates',
  'SLOTS_BY_ARCH',
  'STYLE_DNA_ARCHES',
  'DEFAULT_TRUSS_BY_ARCH',
  'DEFAULT_ORGANIC_BY_ARCH',
  'parseClosedStyleDna',
  'ARCH_TIMBER',
  'bindPropBodySpans',
  'buildBenchBoxes',
  'buildDiningChair',
  'buildChairGeometry',
  'buildPewGeometry',
  'buildSofaGeometry',
  'PROP_DEFINITIONS',
  'SOFA_PEW_VARIANT',
  'SOFA_UPHOLSTERED_VARIANT',
  'ConcretePropKind',
  'resolvePropGeometry',
  'buildAnvilBoxes',
  'buildSwivelChair',
  'buildStoolGeometry',
  'buildCushionGeometry',
  'resolveCeilingDrop',
  'buildCeilingLightBoxes',
  'buildFireplaceBoxes',
  'buildCookingStoveBoxes',
  'emitPropAudioHook',
  'buildOrganicDetailBoxes',
  'TALL_WALL_PROPS',
  'WALL_BACKED_KINDS',
  'buildWoodpileBoxes',
  'buildNightstandBoxes',
  'tableStyleDims',
  'barrelRackBoxes',
  'displayCaseBoxes',
  'holoScreenBoxes',
  'buildStorageBoxes',
  'buildRugBoxes',
  'cabinetBoxes',
  'wardrobeBoxes',
  'buildBedBoxes',
  'buildTerminalBoxes',
  'terminalDeskRows',
  'terminalHoodRows',
  'buildShelvingBoxes',
  'shelfRightItem',
  'shelfLevelItems',
  'buildPotRackBoxes',
  'buildToolRackBoxes',
  'buildWashstandBoxes',
  'buildLoomBoxes',
  'buildQuenchTroughBoxes',
  'buildGrainSacksBoxes',
  'buildLinenBasketBoxes',
  'buildSpiceShelfBoxes',
  'compileRoomSurfaceClutter',
  'CLUTTER_ITEMS',
  'CLUTTER_PALETTES',
  'SURFACE_FUNCTION_POOLS',
  'classifySurfaceFunction',
  'lowerFocalGroupItems',
  'placeSeatRelativeToFocal',
  'FramedFocalGroup',
  'FramedWallLineGroup',
  'lowerGroupProps',
  'CUSTOM_PROP_AST_KINDS',
  'expandCompositeGrouping',
  'isCompositeGroupingKind',
  'COMPOSITE_GROUPING_KINDS',
  'MOOD_EMISSIVE_PACKED',
  'CONTACT_AO_BY_MOOD',
  'SHAFT_MOODS',
  'STYLE_PACKED',
  'moodEmissivePalette',
  'materialsForStyle',
  'STORY_BUILDERS',
  'buildTavernMeal',
  'buildScholarStudy',
  'buildModernWorkspace',
  'buildScifiDiagnostics',
  'buildHearthPrep',
  'buildAlchemyBrew',
  'buildTeaCeremony',
  'tea_ceremony',
  'STRUCTURE_ROLES',
  'readStructureRole',
  'buildingRoleProfile',
  'BUILDING_ROLE_PROFILES',
  'MODERN_URBAN_ROLE_OVERRIDES',
  'structureRoleRules',
  'exclusiveRoles',
  'boostedRoles',
  'ARMOR_PIECE_RIG_NAME',
  ...['LOOK_PRESET_IDS', 'CAMERA_PRESET_IDS', 'WATER_PRESET_IDS', 'DEFAULT_LOOK_PRESET'],
  ...['AMBIENCE_PRESET_IDS', 'AMBIENT_PRESET_IDS', 'AMBIENT_PRESET_RULES', 'WORLD_WEATHER_PRESETS'],
  ...['resolveRolePbrDefaults', 'GAIT_DEFAULT_IDS', 'DEATH_COLLAPSE_RE', 'HAND_BONE_RE'],
  // #1406: the surface record supplies a periodic recipe for each selected layer.
  'synthesizeProceduralTerrainTile',
  'synthesizeProceduralPropTile',
  'synthesizeArchTileSurface',
  'synthesizePropTileSurface',
  'appendArchTileSurfaces',
  'appendPropTileSurfaces',
  'proceduralReliefDepthM',
  'compileTerrainTileSurfaces',
  'buildTerrainPbrAtlas',
  'atlasSlotAlbedoSrgb',
  'applyCliffWeatheringStreaks',
  'TERRAIN_TILE_METADATA',
  'TERRAIN_TILE_FAMILIES',
  'ATLAS_POM_DEPTH_M',
  // #1398: structured declaration errors and diagnostic-only retired syntax.
  'formatDidYouMean',
  'soundDidYouMean',
  'withSuggestion',
  'suggestUnitExpected',
  'LEGACY_TOP_KEYS',
  'unitScopeErrorMessage',
  'kebabKeyErrorMessage',
  // #1401: shared declaration schemas own field checks.
  'lowerTileScalar',
  'readRecord',
  'readChoice',
  'VFX_KEYS',
  'VfxKeyTable',
  'assertVfxKey',
  'addVfxProp',
  'collectRootAssign',
  'specMap',
  'range_sec',
  'readStepField',
  'VARY_SPEC',
  'STEP_SCALARS',
  'REPEAT_SPEC',
  'MASTER_SPEC',
  'LOOP_SPEC',
  'SPACE_SPEC',
  'parseKeyedBlock',
  'readKeyedVal',
  'KeyedField',
  'VOICE_TYPES',
  'ROOT_REQUIRED',
  'applyFieldDefaults',
  'collectPropAssignments',
  'resolveFieldValue',
  'checkUnionValue',
  'checkNumberBounds',
  'resolveNumberValue',
  // #1400: model and module declaration schemas own closed fields and mechanism choices.
  'checkClosedProperties',
  'isOneOf',
  'AssetGeometryReader',
  'frameOrNull',
  'readProfileSetting',
  'readJointChannels',
  'validateVariantDamageProps',
  'assignMaterialMode',
  'readRigHandedness',
  'GAIT_PROPS',
  'GAIT_PROP_NAMES',
  'LAYER_OWN_PROPS',
  'PATTERN_PROPERTIES',
  'GRAIN_ALGORITHMS',
  'JOINT_LIMIT_AXES',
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
  /\bexport\s+design\s+(?:SearchTerms|WeatherRules|DerivationRules|AreaRules|PropRules|StructureRules)\s*\{/u,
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
  /(^|\n)[ \t]*roughness\s*=(?!=)(?![ \t]*(?:[0-9.]|\{\s*base\s*=))/iu,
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

const scanTokenMatches = (text, rel, pattern, out) => {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(lines[i])) !== null) {
      out.push({ kind: 'retired-token', file: rel, line: i + 1, token: match[0] });
    }
  }
};

const scanProductionTokens = (file, source, findings) => {
  scanTokenMatches(source, file, GLOBAL_LEGACY_TOKEN_RE, findings);
  if (
    file.startsWith('packages/library/sdk/three/') ||
    file.startsWith('packages/render-core/src/')
  )
    scanTokenMatches(source, file, THREE_POST_LEGACY_RE, findings);
  if (file.startsWith('packages/library/sdk/unity/') && file.endsWith('.cs'))
    scanTokenMatches(source, file, UNITY_PROPBLOCK_RE, findings);
  const root = 'packages/engine-core/src/';
  if (!file.startsWith(root) || !file.endsWith('.ts') || file.startsWith(root + 'export/')) return;
  const rel = file.slice(root.length);
  const allowed = ['model/exportFormat.ts', 'model/minecraftFormat.ts'].includes(rel);
  if (
    /\bSTRUCTURE_TO_ATLAS_TILE\b|startsWith\(['"]minecraft:/u.test(source) ||
    (!allowed &&
      (source.match(/minecraft:/gu)?.length ?? 0) > (rel === 'project/structure/block.ts' ? 1 : 0))
  )
    findings.push({ kind: 'block', file, message: 'Retired structure block literal or table' });
};
const scanRetiredContractViolations = (file, source) => {
  const findings = [];
  if (
    file.startsWith('packages/') ||
    file.startsWith('apps/') ||
    file.startsWith('scripts/landing/') ||
    file.startsWith('docs/')
  )
    scanProductionTokens(file, source, findings);
  if (
    /^packages\/engine-core\/src\/project\/(?:structure|world)\//u.test(file) &&
    /\b(?:exprToScalar|formatBinaryExpr|assertClosedProps|assertClosedChoice|assertAllowedAttrs|readBlockAssigns|recordWorldProp|collectWorldProps|[A-Z_]+_KEYS)\b/u.test(
      source,
    )
  ) {
    findings.push({
      kind: 'retired-contract',
      file,
      message: 'retired structure or world field reader',
    });
  }
  if (
    file.startsWith('packages/audio-core/src/') &&
    /\b(?:const|function)\s+closed\b/u.test(source)
  ) {
    findings.push({ kind: 'retired-contract', file, message: 'retired sound block reader' });
  }
  const check = (terms, kind, message) => {
    for (const term of terms) if (term.test(source)) findings.push({ kind, file, message });
  };
  if (
    file.endsWith('.ashfox') &&
    /^ashfox 1(?:\s|\/\/[^\n]*(?:\n|$))+structure\b/u.test(source.trim())
  ) {
    check([/\brole\s*=(?!=)/u], 'retired-contract', 'Use structure traits for building selection');
    check(
      [/\b(?:centerpiece|corner|custom_prop)\s+(?:\w+\s*)?\{/u],
      'retired-contract',
      'Use place with an arrangement record',
    );
  }
  check(RETIRED_AUTHORED_CONTRACT_TERMS, 'retired-contract', 'retired authored contract term');
  check(RETIRED_CAPTURE_MODE_TERMS, 'retired-capture', 'retired capture mode term');
  if (!/\.(?:ashfox|md|json)$/u.test(file)) return findings;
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

module.exports = Object.freeze({ RETIRED_FILES, scanRetiredContractViolations });
