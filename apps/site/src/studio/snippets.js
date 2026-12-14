import { galleryDomain } from '../../../../scripts/landing/domains.js';
import { readNineSliceInsets } from './stage2d.js';

const THREE_PKG = 'three';

export const buildAgentPrompt = (entry, lang, agentGuideUrl) => {
  const sourceUrl = new URL(entry.sourceHref, agentGuideUrl).href;
  return lang === 'ko'
    ? `${agentGuideUrl} 를 읽고 ${sourceUrl} 예제를 참고해 비슷한 에셋을 만들어 줘.`
    : `Read ${agentGuideUrl} and use ${sourceUrl} as reference to build a matching ${entry.domain} asset.`;
};

/** CLI lines mirror the CLI argument contract: one source positional plus --json. */
export const buildCliSnippet = (entry) =>
  `npx --no-install ashfox check ${entry.sourcePath} --json\nnpx --no-install ashfox build ${entry.sourcePath} --json`;

/**
 * Path of the downloaded artifact relative to the catalog root. The Download button serves
 * `outputHref`, so engine snippets name exactly that file (worlds keep their chunk folder).
 */
export const catalogFilePath = (entry) => {
  const pathname = String(entry.outputHref || '').split(/[?#]/u)[0];
  const prefix = '/media/catalog/';
  if (!pathname.startsWith(prefix)) {
    throw new Error(`Catalog entry ${entry.id} has no /media/catalog/ output: ${pathname}`);
  }
  return pathname.slice(prefix.length);
};

const fileStem = (file) => file.slice(file.lastIndexOf('/') + 1).replace(/\.[^.]+$/u, '');

const buildThreeSnippet = (entry, format) => {
  if (format === 'world') {
    return `import { createAshfoxRuntime } from './ashfox-runtime.js';

const runtime = createAshfoxRuntime({ scene });
const world = await runtime.loadWorld('${entry.outputHref}');
await world.streamAround([0, 24, 0], 192);`;
  }
  if (format === 'glb') {
    const clip = entry.meta?.clips?.[0];
    const animationImport = clip ? `import * as THREE from '${THREE_PKG}';\n` : '';
    const animationState = clip ? 'let mixer;\n' : '';
    const animationSetup = clip
      ? `
  const clip = gltf.animations.find(c => c.name === ${JSON.stringify(clip)});
  if (clip) {
    mixer = new THREE.AnimationMixer(gltf.scene);
    mixer.clipAction(clip).play();
  }`
      : '';
    const animationUpdate = clip
      ? `

// Call updateAnimation(deltaSeconds) every frame in your existing render loop.
function updateAnimation(deltaSeconds) {
  mixer?.update(deltaSeconds);
}`
      : '';
    return `${animationImport}import { GLTFLoader } from '${THREE_PKG}/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from '${THREE_PKG}/addons/libs/meshopt_decoder.module.js';

${animationState}const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
loader.load('${entry.outputHref}', (gltf) => {
  scene.add(gltf.scene);${animationSetup}
});${animationUpdate}`;
  }
  if (format === 'wav') {
    const loopLine = entry.meta?.loop ? '\n  src.loop = true;' : '';
    return `const ctx = new AudioContext();
const res = await fetch('${entry.outputHref}');
const buf = await ctx.decodeAudioData(await res.arrayBuffer());
const src = ctx.createBufferSource();
src.buffer = buf;${loopLine}
src.connect(ctx.destination);
src.start();`;
  }
  return `import * as THREE from '${THREE_PKG}';

const tex = new THREE.TextureLoader().load('${entry.outputHref}');
tex.magFilter = THREE.NearestFilter;
tex.minFilter = THREE.NearestFilter;
tex.colorSpace = THREE.SRGBColorSpace;`;
};

const buildUnitySnippet = (entry, format) => {
  const file = catalogFilePath(entry);
  if (format === 'world') {
    return `// Ashfox Unity SDK (ashfox build --sdk unity); copy the world folder into StreamingAssets
// runtime is the scene's AshfoxRuntime component
var world = runtime.LoadWorldFromStreamingAssets("${file}");
var chunks = world.ChunksInRadius(transform.position);`;
  }
  if (format === 'glb') {
    return `// Using glTFast (com.unity.cloud.gltfast); copy the .glb into StreamingAssets
var gltf = new GLTFast.GltfImport();
await gltf.Load(System.IO.Path.Combine(Application.streamingAssetsPath, "${file}"));
await gltf.InstantiateMainSceneAsync(transform);`;
  }
  if (format === 'wav') {
    const loopLine = entry.meta?.loop ? '\nsource.loop = true;' : '';
    return `AudioSource source = gameObject.AddComponent<AudioSource>();
source.clip = Resources.Load<AudioClip>("${fileStem(file)}");${loopLine}
source.Play();`;
  }
  return `Texture2D tex = Resources.Load<Texture2D>("${fileStem(file)}");
tex.filterMode = FilterMode.Point;
var sprite = Sprite.Create(tex, new Rect(0, 0, tex.width, tex.height), new Vector2(0.5f, 0.5f), 16f);`;
};

const buildGodotSnippet = (entry, format) => {
  const file = catalogFilePath(entry);
  if (format === 'world') {
    return `# Ashfox Godot SDK (ashfox build --sdk godot); AshfoxRuntime node added as $AshfoxRuntime
func _ready() -> void:
\tvar world = $AshfoxRuntime.load_world("res://assets/${file}")
\tvar chunks = world.chunks_in_radius(Vector3.ZERO)`;
  }
  if (format === 'glb') {
    const clip = entry.meta?.clips?.[0];
    const animLine = clip
      ? `
\tvar player := instance.find_child("AnimationPlayer", true, false) as AnimationPlayer
\tif player != null and player.has_animation(${JSON.stringify(clip)}):
\t\tplayer.play(${JSON.stringify(clip)})`
      : '';
    return `var scene := preload("res://assets/${file}")
func _ready() -> void:
\tvar instance := scene.instantiate()
\tadd_child(instance)${animLine}`;
  }
  if (format === 'wav') {
    const streamSetup = entry.meta?.loop
      ? `var stream := preload("res://assets/${file}").duplicate() as AudioStreamWAV
\tstream.loop_mode = AudioStreamWAV.LOOP_FORWARD
\tstream.loop_begin = 0
\tstream.loop_end = roundi(stream.get_length() * stream.mix_rate)
\tsfx.stream = stream`
      : `sfx.stream = preload("res://assets/${file}")`;
    return `@onready var sfx := AudioStreamPlayer.new()
func _ready() -> void:
\tadd_child(sfx)
\t${streamSetup}
\tsfx.play()`;
  }
  const ns = readNineSliceInsets(entry);
  if (ns) {
    return `var panel := NinePatchRect.new()
panel.texture = preload("res://assets/${file}")
panel.texture_filter = CanvasItem.TEXTURE_FILTER_NEAREST
panel.patch_margin_left = ${ns.left}
panel.patch_margin_top = ${ns.top}
panel.patch_margin_right = ${ns.right}
panel.patch_margin_bottom = ${ns.bottom}`;
  }
  return `var sprite := Sprite2D.new()
sprite.texture = preload("res://assets/${file}")
sprite.texture_filter = CanvasItem.TEXTURE_FILTER_NEAREST`;
};

export const buildUseSnippets = (entry, lang, copy, agentGuideUrl) => {
  const { format } = galleryDomain(entry.domain);
  return [
    {
      id: 'agent',
      label: copy.useAgentPrompt || 'Agent Prompt',
      code: buildAgentPrompt(entry, lang, agentGuideUrl),
    },
    {
      id: 'cli',
      label: copy.useCliBuild || 'CLI Build',
      code: buildCliSnippet(entry),
    },
    {
      id: 'three',
      label: copy.useThreeJs || 'Three.js / Web',
      code: buildThreeSnippet(entry, format),
    },
    {
      id: 'unity',
      label: copy.useUnity || 'Unity C#',
      code: buildUnitySnippet(entry, format),
    },
    {
      id: 'godot',
      label: copy.useGodot || 'Godot GDScript',
      code: buildGodotSnippet(entry, format),
    },
  ];
};
