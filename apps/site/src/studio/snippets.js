import { buildCliSnippet, catalogFilePath } from './artifactPaths.js';
import { galleryDomain } from '../../../../scripts/landing/domains.js';

const THREE_PKG = 'three';

export const buildAgentPrompt = (entry, lang, origin) => {
  const sourceUrl = new URL(entry.sourceHref, origin).href;
  return lang === 'ko'
    ? `npx --no-install ashfox docs agent를 실행하고 ${sourceUrl} 예제를 참고해 비슷한 에셋을 만들어 줘.`
    : `Run npx --no-install ashfox docs agent and use ${sourceUrl} as reference to build a matching ${entry.domain} asset.`;
};

const fileStem = (file) => file.slice(file.lastIndexOf('/') + 1).replace(/\.[^.]+$/u, '');

const buildThreeSnippet = (entry, format) => {
  if (format === 'world') {
    return `import { createAshfoxRuntime } from './ashfox-runtime.js';

const runtime = createAshfoxRuntime({ scene, renderer, camera });
// Extract the world ZIP into the web root.
const world = await runtime.loadWorld('/${catalogFilePath(entry)}');
await world.streamAround(camera);
// Call world.update(deltaSeconds, camera) every frame in your existing render loop.`;
  }
  if (format === 'glb') {
    const clip = entry.meta?.clips?.[0];
    const animationImport = clip ? `import * as THREE from '${THREE_PKG}';\n` : '';
    const animationState = clip ? 'let mixer;\n' : '';
    const animationSetup = clip
      ? `
  const clip = gltf.animations.find(c => c.userData.ashfoxActions.includes(${JSON.stringify(clip)}));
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
tex.magFilter = THREE.${entry.meta?.spriteFilter === 'nearest' ? 'Nearest' : 'Linear'}Filter;
tex.minFilter = THREE.${entry.meta?.spriteFilter === 'nearest' ? 'Nearest' : 'LinearMipmapLinear'}Filter;
tex.colorSpace = THREE.SRGBColorSpace;`;
};

const buildBevySnippet = (entry, format) => {
  const file = catalogFilePath(entry);
  if (format === 'world') {
    return `// Ashfox Bevy 0.20.1 SDK (ashfox build --sdk bevy)
// Extract the world ZIP into assets/ and stream it from its current.json.
commands.insert_resource(AshfoxRegionalWorld {
    key: AssetKey::new("${entry.id}")?,
    current: "${file}".into(),
    sha256: None,
});`;
  }
  if (format === 'glb') {
    return `// Load the exported glTF 2.0 scene via Ashfox's Bevy 0.20.1 SDK.
spawn_gltf_instance(&mut commands, &asset_server, &mut instances, AssetKey::new("${fileStem(file)}")?, "${file}", 0);`;
  }
  if (format === 'wav') {
    return `// Place "${file}" in assets/ and load it with Bevy's AudioSource asset loader.
let audio: Handle<AudioSource> = asset_server.load("${file}");`;
  }
  return `// Place "${file}" in assets/ and load it with Bevy's Image asset loader.
let texture: Handle<Image> = asset_server.load("${file}");`;
};

export const buildUseSnippets = (entry, lang, copy, origin) => {
  const { format } = galleryDomain(entry.domain);
  return [
    {
      id: 'agent',
      label: copy.useAgentPrompt,
      code: buildAgentPrompt(entry, lang, origin),
    },
    {
      id: 'cli',
      label: copy.useCliBuild,
      code: buildCliSnippet(entry),
    },
    {
      id: 'three',
      label: copy.useThreeJs,
      code: buildThreeSnippet(entry, format),
    },
    {
      id: 'bevy',
      label: copy.useBevy,
      code: buildBevySnippet(entry, format),
    },
  ];
};
