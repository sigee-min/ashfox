export const CLI_QUICKSTART_COMMANDS = [
  'npx --no-install ashfox init assets',
  'npx --no-install ashfox library std search biped',
  'npx --no-install ashfox build assets/.ashfoxworkspace.mjs --sdk three --bindings ts',
  'npx --no-install ashfox check assets/.ashfoxworkspace.mjs',
];

export const HANDOFF_MOSAIC = [
  { src: '/media/catalog/thumbs/griffin.png', kind: 'thumb' },
  { src: '/media/catalog/thumbs/tavern.png', kind: 'thumb' },
  { src: '/media/catalog/thumbs/scifi-drone.png', kind: 'thumb' },
  { src: '/media/catalog/thumbs/flame-cleave.png', kind: 'thumb' },
  { src: '/media/catalog/iron-sword.png', kind: 'pixel' },
  { src: '/media/catalog/ui-inventory-panel.png', kind: 'pixel' },
];

export const ENGINE_TARGETS = [
  {
    id: 'three',
    label: 'Three.js',
    flag: '--sdk three --bindings ts',
    fileLabel: 'src/encounter.ts',
    descKey: 'engineDescThree',
    docKey: 'engineDocThree',
    docPath: '/docs/guides/sdk/',
    artifacts: [
      'sdk/ashfox-three.ts',
      'bindings/ashfox-hooks.d.ts',
      '*.glb (MSFT_lod · EXT_meshopt_compression)',
      '*.hooks.json + assets.json',
    ],
    code: `import { createAshfoxRuntime } from './dist/build/sdk/ashfox-three';

const runtime = createAshfoxRuntime({
  scene, audioListener, manifestUrl: './dist/game/assets.json',
});
const griffin = await runtime.spawn('creature.griffin', { position: [4, 0, -2] });
griffin.onCue('melee_hitbox', (cue) => applyDamageCone(cue.worldPosition, cue.data));
griffin.play('wing_display');
// Inside your frame loop:
runtime.update(dt);`,
  },
  {
    id: 'unity',
    label: 'Unity',
    flag: '--sdk unity --bindings cs',
    fileLabel: 'EncounterSpawner.cs',
    descKey: 'engineDescUnity',
    docKey: 'engineDocUnity',
    docPath: '/docs/guides/sdk/',
    artifacts: [
      'sdk/AshfoxRuntime.cs + AshfoxAssetActor.cs',
      'bindings/AshfoxHooks.cs',
      '*.glb (MSFT_lod · KHR_mesh_quantization)',
      '*.hooks.json + assets.json',
    ],
    code: `using Ashfox.Runtime;

runtime.LoadManifestFromStreamingAssets("assets.json");
var actor = runtime.Spawn(
  "creature.griffin", griffinPrefab, new Vector3(4, 0, -2), Quaternion.identity
);
actor.OnCue += cue => HandleGameplayCue(cue.name, cue.worldPosition);
actor.Play("wing_display");`,
  },
  {
    id: 'godot',
    label: 'Godot 4',
    flag: '--sdk godot --bindings gd',
    fileLabel: 'encounter_spawner.gd',
    descKey: 'engineDescGodot',
    docKey: 'engineDocGodot',
    docPath: '/docs/guides/sdk/',
    artifacts: [
      'sdk/ashfox_runtime.gd + ashfox_actor.gd',
      'bindings/ashfox_hooks.gd',
      '*.glb (Marker3D · CollisionShape3D · LOOPSTART)',
      '*.hooks.json + assets.json',
    ],
    code: `@onready var runtime := AshfoxRuntime.new()
func _ready() -> void:
\tadd_child(runtime)
\truntime.load_manifest("res://game-assets/assets.json")
\tvar griffin := runtime.spawn("creature.griffin", preload("res://griffin.tscn"), Vector3(4, 0, -2))
\tgriffin.cue_triggered.connect(func(cue, pos, _d): trigger_cue(cue, pos))
\tgriffin.play("wing_display")`,
  },
  {
    id: 'unreal',
    label: 'Unreal / glTF 2.0',
    flag: 'ashfox build --json',
    fileLabel: 'glTF 2.0 + game_assets',
    descKey: 'engineDescUnreal',
    docKey: 'engineDocUnreal',
    docPath: '/docs/guides/game-assets/',
    artifacts: [
      '*.glb (KHR_mesh_quantization · EXT_meshopt_compression)',
      'MSFT_lod (*_LOD0, *_LOD1, *_LOD2)',
      'anchor_* Empty Nodes + extras.ashfox.hooks',
      '*.structure.json + *.sprite.json + .wav/.ogg',
    ],
    code: `npx --no-install ashfox build assets/.ashfoxworkspace.mjs --json
# -> dist/game/assets.json (unitsPerMeter, colliders, WAV/OGG loop bounds)
# -> dist/models/*.glb (glTF 2.0, KHR_mesh_quantization, EXT_meshopt_compression)
# -> dist/models/*.hooks.json + anchor_<id> nodes + extras.ashfox.hooks`,
  },
  {
    id: 'minecraft',
    label: 'Minecraft',
    flag: 'packs[].format: minecraft_java',
    fileLabel: 'resource-pack + .nbt',
    descKey: 'engineDescMinecraft',
    docKey: 'engineDocMinecraft',
    docPath: '/docs/guides/minecraft-packs/',
    artifacts: [
      'pack.mcmeta + pack.png + game_pack.zip',
      'items/<id>.json + models/item/<id>.json',
      'java_block / geckolib5 / bedrock models',
      '*.nbt (data_version = 3955) + sounds.json + .ogg',
    ],
    code: `npx --no-install ashfox build showcase/.ashfoxworkspace --json
# -> resource-pack/pack.mcmeta + assets/<ns>/items/*.json
# -> structures/*.nbt (java_structure + minecraft:jigsaw anchors)
# -> assets/<ns>/sounds.json + WASM Vorbis .ogg + game_pack.zip`,
  },
];

export const DOMAIN_MATRIX = [
  {
    id: 'model',
    query: '?domain=model',
    titleKey: 'domainModelTitle',
    summaryKey: 'domainModelSummary',
    specsKey: 'domainModelSpecs',
    tag: 'model',
  },
  {
    id: 'structure',
    query: '?domain=structure',
    titleKey: 'domainStructureTitle',
    summaryKey: 'domainStructureSummary',
    specsKey: 'domainStructureSpecs',
    tag: 'structure',
  },
  {
    id: 'sprite',
    query: '?domain=sprite',
    titleKey: 'domainSpriteTitle',
    summaryKey: 'domainSpriteSummary',
    specsKey: 'domainSpriteSpecs',
    tag: 'sprite / tile / ui_9slice',
  },
  {
    id: 'vfx',
    query: '?domain=vfx',
    titleKey: 'domainVfxTitle',
    summaryKey: 'domainVfxSummary',
    specsKey: 'domainVfxSpecs',
    tag: 'vfx',
  },
  {
    id: 'sound',
    query: '?domain=sound',
    titleKey: 'domainSoundTitle',
    summaryKey: 'domainSoundSummary',
    specsKey: 'domainSoundSpecs',
    tag: 'sound (48kHz)',
  },
];

export const COMPARISON_ROWS = [
  {
    capKey: 'compRow1Cap',
    ashfoxKey: 'compRow1Ashfox',
    diffKey: 'compRow1Diff',
    manualKey: 'compRow1Manual',
  },
  {
    capKey: 'compRow2Cap',
    ashfoxKey: 'compRow2Ashfox',
    diffKey: 'compRow2Diff',
    manualKey: 'compRow2Manual',
  },
  {
    capKey: 'compRow3Cap',
    ashfoxKey: 'compRow3Ashfox',
    diffKey: 'compRow3Diff',
    manualKey: 'compRow3Manual',
  },
  {
    capKey: 'compRow4Cap',
    ashfoxKey: 'compRow4Ashfox',
    diffKey: 'compRow4Diff',
    manualKey: 'compRow4Manual',
  },
  {
    capKey: 'compRow5Cap',
    ashfoxKey: 'compRow5Ashfox',
    diffKey: 'compRow5Diff',
    manualKey: 'compRow5Manual',
  },
  {
    capKey: 'compRow6Cap',
    ashfoxKey: 'compRow6Ashfox',
    diffKey: 'compRow6Diff',
    manualKey: 'compRow6Manual',
  },
];

export const AUDIT_GATES = [
  { titleKey: 'gate1Title', specKey: 'gate1Spec', descKey: 'gate1Desc' },
  { titleKey: 'gate2Title', specKey: 'gate2Spec', descKey: 'gate2Desc' },
  { titleKey: 'gate3Title', specKey: 'gate3Spec', descKey: 'gate3Desc' },
  { titleKey: 'gate4Title', specKey: 'gate4Spec', descKey: 'gate4Desc' },
  { titleKey: 'gate5Title', specKey: 'gate5Spec', descKey: 'gate5Desc' },
  { titleKey: 'gate6Title', specKey: 'gate6Spec', descKey: 'gate6Desc' },
];

export const computeCatalogCounts = (catalog = []) => {
  const counts = {
    all: catalog.length,
    model: 0,
    structure: 0,
    vfx: 0,
    sprite: 0,
    tile: 0,
    sound: 0,
  };
  for (const item of catalog) {
    if (item?.domain) counts[item.domain] = (counts[item.domain] || 0) + 1;
  }
  return { ...counts, twod: counts.sprite + counts.tile };
};

const CATALOG_HREF_KEYS = [
  'outputHref',
  'thumbHref',
  'previewHref',
  'alternateHref',
  'alternateWaveHref',
];

export const buildCatalogVersionMap = (catalog = []) => {
  const versions = {};
  for (const item of catalog) {
    if (!item) continue;
    for (const key of CATALOG_HREF_KEYS) {
      const href = item[key];
      if (typeof href === 'string' && href.startsWith('/media/catalog/')) {
        versions[href.split('?')[0]] = href;
      }
    }
  }
  return versions;
};
