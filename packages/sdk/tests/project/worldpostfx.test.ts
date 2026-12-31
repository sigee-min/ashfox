import assert from 'node:assert/strict';
import { STOCK_QUALITY, type LookQualityTier } from '../../../library/sdk/spec/look';
import {
  LPV_COS_C0,
  createVoxelGiBrick,
  propagateLpvStep,
  voxelGiCellIndex,
} from '../../../library/sdk/spec/voxelGi';
import * as browser from '../../../engine-core/tests/support/chromeHarness';
import { registerTest } from '../../../engine-core/tests/support/pending';
import { NIGHT, noonWorld } from '../support/worldatmo';

// 1. Pure data: per-tier quality specs.
{
  for (const [tier, msaa, csmCascades, cloudLayers, waterCaustics] of [
    ['ultra', 4, 4, 3, 2],
    ['high', 4, 3, 2, 2],
    ['balanced', 2, 2, 2, 1],
    ['mobile', 0, 1, 1, 1],
  ] as [LookQualityTier, number, number, number, number][]) {
    const spec = STOCK_QUALITY[tier];
    assert.deepEqual(
      [spec.msaaSamples, spec.csmCascades, spec.cloudLayers, spec.waterCausticOctaves],
      [msaa, csmCascades, cloudLayers, waterCaustics],
    );
  }
}

// 2. Real Chrome WebGL2 execution: direct Three.js sky + AshfoxPostGraph auto-exposure/TAA/UI.
const BROWSER_SKY = `
import * as THREE from 'three';
import { STOCK_QUALITY } from './packages/library/sdk/spec/quality';
import { planPostTargets } from './packages/library/sdk/spec/post';
import { createWaterSurfaceRegistry } from './packages/library/sdk/three/core/worldWaterMount';
import { renderSky, skyModes } from './packages/sdk/tests/support/skypixels';
import { registerWorldSunVisibilityPass } from './packages/library/sdk/three/core/sunVisibility';
import { ThreeWaterSnapshotPool } from './packages/library/sdk/three/core/depthSurface';
import { createAshfoxWorldAtmosphere, AshfoxPostGraph, createCrowdGroup, loadPoseModule, createWorldWeatherController, withRenderState } from './packages/library/sdk/three/adapters/v185';
import { createWorldPointShadows } from './packages/library/sdk/three/core/worldPointShadows';
import { WetnessController } from './packages/library/sdk/spec/wetness';
import { PostTargetPool } from './packages/library/sdk/three/core/postTargets';
import { PostGbufferPass } from './packages/library/sdk/three/core/postGbuffer';
import { WATER_BODY_KINDS } from './packages/library/sdk/spec/water';
import {
  createPhase2FrameController,
  type Phase2VoxelGiBrick,
  type Phase2VoxelGiChunkInput,
  type Phase2VoxelGiProducer,
} from './packages/library/sdk/three/core/temporalCamera/frameBindings';
import { createThreeVoxelGiPass } from './packages/library/sdk/three/core/voxelGi';
import {
  VOXEL_GI_BRICK_CORE,
  VOXEL_GI_BRICK_HALO,
  encodeVoxelGiPayload,
} from './packages/library/sdk/spec/voxelGi';
import postGlsl from './packages/library/sdk/three/adapters/v185/shaders/post.glsl';

${browser.THREE_TEST_PRELUDE}
export async function run({ worldMeta, weatherTint }) {
  const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
  renderer.setSize(32, 24);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.NeutralToneMapping;
  failOnShaderError(renderer);
  const gl = renderer.getContext();
  const skyPixels: Record<string, number[]> = {};
  for (const mode of skyModes) {
    const scene = new THREE.Scene();
    renderSky(scene, renderer, mode, worldMeta);
    const px = new Uint8Array(4);
    gl.readPixels(16, 12, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    skyPixels[mode] = [...px];
  }
  const graph = new AshfoxPostGraph(renderer, 'high');
  const cam = new THREE.PerspectiveCamera(50, 1, 0.25, 100);
  cam.position.set(0, 1, 4); cam.lookAt(0, 0, 0); cam.updateMatrixWorld(true);
  const savedProj = [...cam.projectionMatrix.elements];
  const scene = new THREE.Scene();
  const box = new THREE.Mesh(new THREE.BoxGeometry(4, 4, 1), new THREE.MeshBasicMaterial({ color: new THREE.Color(0.02, 0.02, 0.02) }));
  const ui = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ color: new THREE.Color(50, 50, 50) }));
  ui.position.set(0, 0.5, 2); ui.userData.ashfoxUi = true;
  const uiGroup = new THREE.Group(); uiGroup.add(ui);
  const hiddenUi = new THREE.Mesh(new THREE.PlaneGeometry(4, 4), new THREE.MeshBasicMaterial({ color: new THREE.Color(0, 50, 0) }));
  hiddenUi.position.set(0, 0.5, 2.5); hiddenUi.userData.ashfoxUi = true;
  const hiddenGroup = new THREE.Group(); hiddenGroup.visible = false; hiddenGroup.add(hiddenUi);
  scene.add(box, uiGroup, hiddenGroup);
  const sun = new THREE.DirectionalLight();
  let shadows = 0;
  box.onBeforeShadow = () => { shadows++; };
  renderer.shadowMap.enabled = sun.castShadow = box.castShadow = true;
  scene.add(sun);
  graph.render(scene, cam, { autoExposure: true, taa: true, dtSeconds: 0.5, cameraCut: true, worldKey: 'w1' });
  if (shadows !== 1 || !renderer.shadowMap.autoUpdate) throw new Error('Expected one sun shadow draw, got ' + shadows);
  renderer.shadowMap.enabled = box.castShadow = false;
  scene.remove(sun); sun.shadow.dispose();
  const uiPx = new Uint8Array(4); gl.readPixels(16, 12, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, uiPx);
  graph.render(scene, cam, { autoExposure: true, taa: true, dtSeconds: 0.5, worldKey: 'w1' });
  const darkEv = graph.readExposureState()?.adaptedEv ?? NaN;
  const projAfter = [...cam.projectionMatrix.elements];
  const s1 = graph.getStats();
  const pGraph = new AshfoxPostGraph(renderer, 'high');
  const catchProj = (c: THREE.PerspectiveCamera) => { try { pGraph.render(scene, c, { exposureEv: 0 }); return ''; } catch (e) { return (e as Error).message; } };
  const coldMsgs = [NaN, Infinity].map((v) => ((cam.projectionMatrix.elements[0] = v), catchProj(cam)));
  cam.projectionMatrix.fromArray(savedProj);
  pGraph.render(scene, cam, { exposureEv: 0, cameraCut: true });
  const pResets = pGraph.getStats().historyResets;
  const warmMsgs = [NaN, Infinity].map((v) => ((cam.projectionMatrix.elements[0] = v), catchProj(cam)));
  const cam2 = new THREE.PerspectiveCamera(50, 1, 0.25, 100);
  cam2.position.copy(cam.position); cam2.lookAt(0, 0, 0); cam2.updateMatrixWorld(true);
  cam2.projectionMatrix.elements[0] = NaN;
  const cam2Msg = catchProj(cam2);
  cam.projectionMatrix.fromArray(savedProj);
  const resetDelta = pGraph.getStats().historyResets - pResets;
  const drawOk = () => {
    gl.clear(gl.COLOR_BUFFER_BIT); pGraph.render(scene, cam, { exposureEv: 0 });
    const p = new Uint8Array(4); gl.readPixels(16, 12, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, p);
    return p[3] === 255 && p[0]! > 240;
  };
  const restoreOk = drawOk();
  {
    const sky = new THREE.Scene(), model = new THREE.Group(), geometry = box.geometry.clone();
    const weights = new Float32Array(geometry.attributes.position.count * 4);
    geometry.setAttribute('skinIndex', new THREE.Float32BufferAttribute(weights, 4));
    for (let i = 0; i < weights.length; i += 4) weights[i] = 1;
    geometry.setAttribute('skinWeight', new THREE.Float32BufferAttribute(weights, 4));
    model.add(new THREE.Mesh(geometry, box.material));
    const rows = [-1, 3].flatMap(x => [0.125,0,0,x, 0,0.125,0,0, 0,0,0.125,0]);
    const bind = () => createCrowdGroup('box', { scene: model, animations: [] }, {
      texture: 'box.bin', schemaVersion: 2, boneCount: 1, texelsPerBone: 3,
      width: 3, height: 2, fps: 1, format: 'rgba16f',
      clips: { move: { id: 0, clipId: 'move', startRow: 0, frameCount: 2, durationSeconds: 1, loop: 'loop' } }
    }, Uint16Array.from(rows, THREE.DataUtils.toHalfFloat), 1, sky);
    let error = '';
    try { bind(); } catch (e) { error = (e as Error).message; }
    ok(error.includes('await loadPoseModule()') && !sky.children.length, 'cold crowd must fail before attachment');
    await loadPoseModule(() => fetch('${browser.voxelModuleUrl()}'));
    const crowd = bind();
    const row = new Uint8Array(32 * 4);
    for (const phase of [0, 0.5]) {
      crowd.play(0, 'move', { phase }); crowd.commit();
      pGraph.render(sky, cam, { debugView: 'depth' });
      gl.readPixels(0, 12, 32, 1, gl.RGBA, gl.UNSIGNED_BYTE, row);
      if (!row[(phase ? 24 : 8) * 4] || row[16 * 4] || row[(phase ? 8 : 24) * 4])
        throw new Error('Animated depth must follow the box and leave sky clear');
    }
    crowd.dispose(); geometry.dispose();
  }
  cam.fov = 70; cam.updateProjectionMatrix();
  const fovOk = drawOk();
  const postPool = new PostTargetPool();
  for (const tier of ['high', 'ultra', 'mobile', 'balanced'] as const) {
    pGraph.setTier(tier);
    for (const [w,h] of [[1920,1080],[127,63],[1,1],tier === 'balanced' ? [2880,1800] : [2048,1080],[32,24]]) {
      renderer.setSize(w,h,false); pGraph.render(scene,cam);
      const cap = pGraph.getStats(), plan = planPostTargets(w,h,tier).memory;
      const scale = Math.max(1,w*h/(1920*1080));
      postPool.ensure(w,h,tier);
      const history = new Set([postPool.taaHistoryA, postPool.taaHistoryB, postPool.historyA, postPool.historyB,
        postPool.screenLightA, postPool.screenLightB, postPool.prevDepthNormal, postPool.currObjectId,
        postPool.prevObjectId, postPool.exposureA, postPool.exposureB]);
      const depths = new Set();
      let transient = 0, temporal = 0;
      for (const target of new Set(Object.values(postPool).flat())) {
        if (!(target instanceof THREE.WebGLRenderTarget) || (tier === 'mobile' && target === postPool.scene)) continue;
        const area = target.width * target.height;
        for (const tex of target.textures) {
          const bytes = area * (tex.type === THREE.HalfFloatType ? 2 : 1) * (tex.format === THREE.RGFormat ? 2 : 4);
          if (history.has(target)) temporal += bytes;
          else transient += bytes;
        }
        const depth = target.depthTexture ?? target;
        if (target.depthBuffer && !depths.has(depth)) transient += area * 4;
        depths.add(depth);
      }
      eq(plan.transientBytes, transient, 'Transient attachments');
      eq(plan.temporalBytes, temporal, 'History attachments');
      eq(postPool.bloomUp.length, Math.max(0, postPool.bloomDown.length - 1), 'Bloom reconstruction');
      postPool.release();
      if (cap.tier !== tier || cap.width !== w || cap.height !== h || w !== gl.drawingBufferWidth || h !== gl.drawingBufferHeight ||
          cap.budgetBytes !== Math.floor(STOCK_QUALITY[tier].post.transientBudgetMb * 2**20 * scale) ||
          cap.temporalBudgetBytes !== Math.floor(STOCK_QUALITY[tier].sampling.extraBudgetMb * 2**20 * scale) ||
          cap.transientBytes !== plan.transientBytes || cap.temporalBytes !== plan.temporalBytes ||
          cap.transientBytes > cap.budgetBytes || cap.temporalBytes > cap.temporalBudgetBytes ||
          cap.taaActive !== (tier !== 'mobile') || (tier === 'balanced' && scale > 1 && cap.passesExecuted !== 24))
        throw new Error('Missing post passes or invalid budgets: ' + JSON.stringify(cap));
    }
  }
  const limit = renderer.capabilities.maxTextureSize, allocations = gl.createTexture;
  let attempted = false;
  gl.createTexture = () => { attempted = true; return allocations.call(gl); };
  renderer.setSize(33,24,false); renderer.capabilities.maxTextureSize = 32;
  const unsupported = catchProj(cam);
  renderer.capabilities.maxTextureSize = limit; gl.createTexture = allocations; renderer.setSize(32,24,false);
  if (!unsupported || attempted) throw new Error('Unsupported frame must fail before allocation');
  cam.fov = 50; cam.updateProjectionMatrix(); pGraph.dispose();
  const projCheck = { coldMsgs, warmMsgs, cam2Msg, resetDelta, restoreOk, fovOk };
  (box.material as THREE.MeshBasicMaterial).color.setRGB(4, 4, 4);
  graph.render(scene, cam, { autoExposure: true, taa: true, dtSeconds: 0.5, worldKey: 'w1' });
  graph.render(scene, cam, { autoExposure: true, taa: true, dtSeconds: 0.5, worldKey: 'w1' });
  const brightEv = graph.readExposureState()?.adaptedEv ?? NaN;
  const s2 = graph.getStats();
  graph.render(scene, cam, { autoExposure: true, taa: true, dtSeconds: 1 / 60, worldKey: 'w2' });
  const s3 = graph.getStats();
  const draws: [string, number, ...number[]][] = [];
  const origRender = renderer.render.bind(renderer);
  renderer.render = (sc, cm) => {
    const u = (sc.children[0] as THREE.Mesh | undefined)?.material as THREE.ShaderMaterial | undefined;
    if (u?.uniforms?.uEnvHorizon && u?.uniforms?.uHistoryValid)
      draws.push([
        'ssr',
        u.uniforms.uHistoryValid.value,
        ...u.uniforms.uEnvHorizon.value.toArray(),
        ...u.uniforms.uEnvZenith.value.toArray(),
      ]);
    else if (u?.uniforms?.uUseTaa && u?.uniforms?.uBaseAlpha) draws.push(['taa', u.uniforms.uHistoryValid.value]);
    return origRender(sc, cm);
  };
  const seq: [number, number][] = [];
  for (const opts of [{ envHorizon: new THREE.Color(1, 0, 0), envZenith: new THREE.Color(0, 1, 0) }, { passes: { ssr: false }, cameraCut: true }, {}, {}, { invalidHistory: true }, { surfaceWetness: 0.9, puddleCoverage: 0.8 }, { surfaceWetness: 0, puddleCoverage: 0 }, { passes: { ssr: false }, taa: true }, { passes: { ssr: false }, taa: true }]) {
    graph.render(scene, cam, opts);
    const st = graph.getStats(); seq.push([st.jitterIndex, st.historyResets]);
  }
  renderer.render = origRender;
  const dsScene = new THREE.Scene(), dsBg = new THREE.Color(0x0000ff); dsScene.background = dsBg;
  const dsWaterMat = new THREE.ShaderMaterial({
    uniforms: { uHasSceneDepth: { value: 0 }, uSceneColorMap: { value: null }, uSceneDepthMap: { value: null } },
    vertexShader: 'void main() { gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: 'uniform float uHasSceneDepth; void main() { gl_FragColor = uHasSceneDepth > 0.5 ? vec4(0.0, 1.0, 0.0, 1.0) : vec4(0.0, 0.0, 1.0, 0.5); }',
    transparent: true, depthWrite: false, blending: THREE.NoBlending,
  });
  const dsCnt = [0, 0, 0];
  const dsHost = new THREE.Mesh(new THREE.PlaneGeometry(8, 8), new THREE.MeshBasicMaterial({ color: 0x003344 }));
  const dsWater = new THREE.Mesh(new THREE.PlaneGeometry(1.2, 1.2), dsWaterMat);
  dsWater.position.set(0, 0.25, 1.5); dsWater.userData.ashfoxRole = 'water';
  const dsTrans = new THREE.Mesh(new THREE.PlaneGeometry(0.4, 0.4), new THREE.MeshBasicMaterial({ color: 0xffff00, transparent: true, depthWrite: false }));
  dsTrans.position.set(-1.1, 0.25, 1.5);
  [dsHost, dsWater, dsTrans].forEach((m, i) => { m.onBeforeRender = (r) => { if (!r.autoClear) dsCnt[i] += 1; }; });
  dsHost.add(dsWater, dsTrans); dsScene.add(dsHost);
  const opaqueScene = new THREE.Scene();
  const dsOpaque = new THREE.Mesh(new THREE.PlaneGeometry(8, 8), new THREE.MeshBasicMaterial({ color: new THREE.Color(1, 0, 0) }));
  dsOpaque.position.set(0, 0, 1); opaqueScene.add(dsOpaque);
  let dsBindCalls = 0; let dsUnbindCalls = 0;
  const dsProducers = {
    ids: ['depthSurface'], giUniforms: {}, isDisposed: () => false, setTier() {},
    updateAtmosphere() {}, syncGi() {}, syncSun() {}, trackWaterMaterials() {},
    dispose() {},
    depthSurface: {
      getStats: () => ({ width: 32, height: 24, allocations: 0, captures: 0, estimatedBytes: 0, disposed: false }),
      getTexture: () => null, getDepthTexture: () => null, ensureSize: () => false,
      capture() {}, dispose() {},
      bindMaterials(mats: readonly THREE.ShaderMaterial[]) { dsBindCalls += 1; for (const m of mats) m.uniforms.uHasSceneDepth.value = 1; },
      unbindMaterials(mats: readonly THREE.ShaderMaterial[]) { dsUnbindCalls += 1; for (const m of mats) m.uniforms.uHasSceneDepth.value = 0; },
      presentOpaque(r: THREE.WebGLRenderer) {
        const prev = r.autoClear; r.autoClear = false;
        try { r.render(opaqueScene, cam); } finally { r.autoClear = prev; }
      },
    },
  };
  renderer.autoClear = true;
  graph.render(dsScene, cam, { producers: dsProducers as never, passes: { gtao: false, ssr: false, bloom: false, agx: false }, cameraCut: true });
  const dsPx = new Uint8Array(4); gl.readPixels(16, 12, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, dsPx);
  const dsOutPx = new Uint8Array(4); gl.readPixels(2, 2, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, dsOutPx);
  const dsDraws = [...dsCnt];
  const dsAutoClearAfter = renderer.autoClear;
  const dsDepthAfter = dsWaterMat.uniforms.uHasSceneDepth.value as number;
  const dsOkState = [dsScene.background === dsBg, renderer.shadowMap.autoUpdate, cam.layers.mask === 1, dsHost.visible, dsWater.visible, dsTrans.visible];
  let dsThrew = false;
  renderer.render = (sc, cm) => { if (sc === dsScene && !renderer.autoClear) throw new Error('mid-render'); return origRender(sc, cm); };
  try { graph.render(dsScene, cam, { producers: dsProducers as never, passes: { gtao: false, ssr: false, bloom: false, agx: false } }); } catch { dsThrew = true; } finally { renderer.render = origRender; }
  const dsDepthAfterThrow = dsWaterMat.uniforms.uHasSceneDepth.value as number;
  const dsAutoClearAfterThrow = renderer.autoClear;
  const dsThrowState = [dsScene.background === dsBg, renderer.shadowMap.autoUpdate, cam.layers.mask === 1, dsHost.visible, dsWater.visible, dsTrans.visible];
  dsHost.visible = false; dsScene.add(dsWater); dsWater.scale.set(8, 8, 1);
  graph.render(dsScene, cam, { producers: dsProducers as never, passes: { gtao: false, ssr: false, bloom: false, agx: false }, transparent: true, cameraCut: true });
  const dsReusePx = new Uint8Array(4); gl.readPixels(16, 12, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, dsReusePx);
  dsWaterMat.dispose();
  // The water shows its snapshot unchanged, so the frame with water hidden, one draw of everything,
  // is the reference for the real capture plus continuation.
  const oSc = new THREE.Scene(), oCam = new THREE.PerspectiveCamera(60, 4 / 3, 0.1, 50), oPool = new ThreeWaterSnapshotPool();
  oCam.position.set(0, 1.5, 3); oCam.lookAt(0, 0.3, 0);
  const oPut = (g: THREE.BufferGeometry, m: THREE.Material, x: number, y: number, z: number) => { const o = new THREE.Mesh(g, m); o.position.set(x, y, z); oSc.add(o); return o; };
  const oFlat = (color: number, more: THREE.MeshBasicMaterialParameters = {}) => new THREE.MeshBasicMaterial({ color, ...more });
  const oHalf = { transparent: true, opacity: 0.5, depthWrite: false };
  const oSky = oPut(new THREE.SphereGeometry(20), oFlat(0x335577, { side: THREE.BackSide, depthWrite: false }), 0, 0, 0);
  oPut(new THREE.PlaneGeometry(8, 8).rotateX(-Math.PI / 2), oFlat(0x886633), 0, -1, 0);
  oPut(new THREE.BoxGeometry(1.5, 1.5, 0.2), oFlat(0x448844), 1.2, 0.4, 0);
  oPut(new THREE.PlaneGeometry(0.8, 0.8), oFlat(0xff0000, oHalf), 1.2, 0.4, 0.5);
  oPut(new THREE.PlaneGeometry(1.5, 1), oFlat(0x404040, { ...oHalf, blending: THREE.AdditiveBlending }), 0.8, 1.6, 0);
  oPut(new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2), oFlat(0xffff00, oHalf), -1.2, -0.5, 0.5);
  const oWater = oPut(new THREE.PlaneGeometry(3, 8).rotateX(-Math.PI / 2), new THREE.ShaderMaterial({
    uniforms: { uSceneColorMap: { value: null }, uResolution: { value: new THREE.Vector2() } },
    vertexShader: 'void main() { gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: 'uniform sampler2D uSceneColorMap; uniform vec2 uResolution; void main() { gl_FragColor = texture(uSceneColorMap, gl_FragCoord.xy / uResolution); }',
    transparent: true, depthWrite: false,
  }), -1.5, 0, 0);
  oWater.userData.ashfoxRole = 'water';
  let oSkyDraws = 0; oSky.onBeforeRender = () => { oSkyDraws += 1; };
  const oFrame = () => {
    oSkyDraws = 0;
    graph.render(oSc, oCam, { producers: { ...dsProducers, depthSurface: oPool } as never, passes: { gtao: false, ssr: false, bloom: false, agx: false }, taa: false, exposureEv: 0, cameraCut: true });
    const px = new Uint8Array(32 * 24 * 4); gl.readPixels(0, 0, 32, 24, gl.RGBA, gl.UNSIGNED_BYTE, px);
    return { px, sky: oSkyDraws };
  };
  const oOff = (a: Uint8Array, b: Uint8Array) => a.reduce((n, v, i) => Math.max(n, Math.abs(v - b[i]!)), 0);
  const oWith = oFrame(); oWater.visible = false; const oRef = oFrame(); oWater.visible = true;
  const oSun = new THREE.DirectionalLight(); oSc.add(oSun);
  let waterShadows = 0;
  oSky.onBeforeShadow = () => { waterShadows++; };
  renderer.shadowMap.autoUpdate = false;
  renderer.shadowMap.enabled = renderer.shadowMap.needsUpdate = oSun.castShadow = oSky.castShadow = true;
  oFrame(); oFrame();
  if (waterShadows !== 1 || renderer.shadowMap.needsUpdate || renderer.shadowMap.autoUpdate) throw new Error('Expected one requested water shadow draw, got ' + waterShadows);
  renderer.shadowMap.autoUpdate = true; renderer.shadowMap.enabled = oSky.castShadow = false;
  oSc.remove(oSun); oSun.shadow.dispose();
  // Again with a near parallax surface, which the capture draws in its own split passes.
  const oOrmh = new THREE.DataArrayTexture(new Uint8Array([255, 128, 0, 128]), 1, 1, 1); oOrmh.needsUpdate = true;
  const oPomGeo = new THREE.PlaneGeometry(2, 4, 4, 4).rotateX(-Math.PI / 2);
  oPomGeo.setAttribute('uv1', new THREE.Float32BufferAttribute(new Float32Array(50), 2)); oPomGeo.setDrawRange(0, oPomGeo.index!.count);
  const oPomMat = new THREE.MeshStandardMaterial({ color: 0x887766, userData: { ashfoxTerrainArray: { pomDepthM: [0.08] } } });
  oPomMat.customProgramCacheKey = () => 'once|pom:8';
  oPomMat.onBeforeCompile = (sh) => { Object.assign(sh.uniforms, { uAshfoxTerrainOrmhArr: { value: oOrmh }, uAshfoxHasOrmhArr: { value: 1 }, uAshfoxPomDepth: { value: Array.from({ length: 64 }, () => new THREE.Vector4(0.08, 0, 0, 0)) }, uAshfoxTerrainUvScale: { value: 1 } }); sh.fragmentShader += '\\n#define ASHFOX_POM_STEPS 8\\n#define ASHFOX_POM_SHADOW_STEPS 0\\n#define ASHFOX_POM_DEPTH_WRITE 1\\n// @ashfox:frag-depth-start\\n// @ashfox:frag-depth-end\\n'; };
  const oPom = oPut(oPomGeo, oPomMat, 1.5, -0.3, 1); let oPomDraws = 0; oPom.onBeforeRender = () => { oPomDraws += 1; };
  oFrame(); const oNear = oFrame(); oPomDraws = 0; const oNext = oFrame();
  const once = { off: oOff(oWith.px, oRef.px), sky: [oWith.sky, oRef.sky, oNext.sky], repeat: oOff(oNear.px, oNext.px), pomDraws: oPomDraws };
  const pool = { id: 'pool', body: 0, surface: 0, direction: [0,0,0], outlet: null, effect: null };
  const mounted = createWaterSurfaceRegistry({ sampleMedium: () => oCam.position.y < 0
    ? { medium: pool, state: 'submerged', weight: 1, surface: 0, events: [] } : undefined });
  mounted.meshes.add(oWater); mounted.syncBinding();
  for (const [y, reset] of [[1, 0], [-0.2, 1], [-0.3, 0], [0.1, 1]]) {
    oCam.position.set(-1.5, y, 0); oCam.updateMatrixWorld();
    mounted.updateUnderwater(oSc, oCam, true);
    const before = graph.getStats().historyResets;
    graph.render(oSc, oCam);
    if (y !== 1) eq(graph.getStats().historyResets - before, reset, 'Eye crossed water surface');
  }
  mounted.dispose(oSc);
  oPool.dispose(); oOrmh.dispose(); oSc.traverse((o) => { const m = o as THREE.Mesh; if (m.isMesh) { m.geometry.dispose(); (m.material as THREE.Material).dispose(); } });
  const shaftData = new Uint16Array([0, THREE.DataUtils.toHalfFloat(1), 0, THREE.DataUtils.toHalfFloat(10)]);
  const shaftRt = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, format: THREE.RGBAFormat, depthBuffer: false });
  const shaftTex = new THREE.DataTexture(shaftData, 1, 1, THREE.RGBAFormat, THREE.HalfFloatType);
  shaftTex.minFilter = THREE.LinearFilter; shaftTex.magFilter = THREE.LinearFilter; shaftTex.needsUpdate = true;
  Object.defineProperty(shaftRt, 'texture', { value: shaftTex });
  let shaftCompositeCalls = 0;
  const svScene = new THREE.Scene();
  registerWorldSunVisibilityPass(svScene, {
    setPostManaged() {}, isDisposed: () => false,
    active: true,
    uniforms: { uAshfoxSunVisReady: { value: 1 }, uAshfoxSunVisDir: { value: new THREE.Vector4(0, 1, 0, 1) }, uAshfoxShaftParams: { value: new THREE.Vector4(1, 0, 50, 100) } },
    renderShafts: () => shaftRt,
    compositeShafts: () => { shaftCompositeCalls += 1; },
    getShaftTarget: () => shaftRt,
  } as never);
  svScene.add(new THREE.Mesh(new THREE.PlaneGeometry(8, 8), new THREE.MeshBasicMaterial({ color: 0 })));
  graph.render(svScene, cam, { passes: { gtao: false, ssr: false, bloom: false, agx: false }, taa: false, cameraCut: true });
  const svNoTaa = new Uint8Array(4); gl.readPixels(16, 12, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, svNoTaa);
  graph.render(svScene, cam, { passes: { gtao: false, ssr: false, bloom: false, agx: false }, taa: true, cameraCut: true });
  const svTaa = new Uint8Array(4); gl.readPixels(16, 12, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, svTaa);
  shaftTex.dispose(); shaftRt.dispose();
  (box.material as THREE.MeshBasicMaterial).color.setRGB(0.2, 0.1, 0.05);
  const mGraph = new AshfoxPostGraph(renderer, 'mobile');
  const mCalls: [boolean, boolean, boolean, boolean][] = [];
  renderer.render = (sc, cm) => { mCalls.push([!renderer.getRenderTarget(), renderer.toneMapping === THREE.NeutralToneMapping, renderer.toneMappingExposure === 1, renderer.autoClear]); return origRender(sc, cm); };
  mGraph.render(scene, cam, { exposureEv: 0, autoExposure: true, taa: true });
  renderer.render = origRender;
  const mRead = (x: number, y: number) => { const p = new Uint8Array(4); gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, p); return [...p]; };
  const mSnap = () => [renderer.toneMapping === THREE.NeutralToneMapping, renderer.toneMappingExposure === 1, renderer.autoClear, !renderer.getRenderTarget(), box.visible, uiGroup.visible, ui.visible, !hiddenGroup.visible];
  const mUiPx = mRead(16, 12), mScenePx = mRead(2, 2), mOk = mSnap(), mSt = mGraph.getStats();
  uiGroup.visible = false;
  mGraph.render(scene, cam, { exposureEv: 0, autoExposure: true, taa: true });
  const mHiddenPx = mRead(16, 12), mSceneNoUiPx = mRead(2, 2);
  uiGroup.visible = true;
  let mFailThrew = false, mFailCalls = 0;
  renderer.render = () => { mFailCalls += 1; throw new Error('scene fail'); };
  try { mGraph.render(scene, cam, { exposureEv: 0 }); } catch { mFailThrew = true; }
  renderer.render = origRender;
  const darkM = new THREE.MeshBasicMaterial({ color: new THREE.Color(0.04, 0.18, 0.5) });
  const darkSc = new THREE.Scene().add(new THREE.Mesh(new THREE.PlaneGeometry(8, 8), darkM));
  const darkMob = new AshfoxPostGraph(renderer, 'mobile');
  darkMob.render(darkSc, cam, { exposureEv: 0, passes: { agx: false } }); const mDark = mRead(16, 12);
  darkMob.render(darkSc, cam, { exposureEv: 0, passes: { agx: true } }); const mAgx0 = mRead(16, 12);
  darkMob.render(darkSc, cam, { exposureEv: 1, passes: { agx: true } }); const mAgx1 = mRead(16, 12);
  darkM.transparent = true; darkM.opacity = 0.5; darkM.needsUpdate = true;
  darkMob.render(darkSc, cam, { exposureEv: 0, transparent: true, passes: { agx: false } }); const mTrans = mRead(16, 12);
  darkMob.dispose(); darkM.transparent = false; darkM.opacity = 1; darkM.needsUpdate = true;
  const emSc = new THREE.Scene().add(new THREE.Mesh(new THREE.PlaneGeometry(8, 8), new THREE.MeshStandardMaterial({ color: 0, emissive: new THREE.Color(0, 0.8, 0), emissiveIntensity: 1 })));
  const emOpts = { exposureEv: 0, passes: { gtao: false, ssr: false, bloom: false, agx: false }, debugView: 'emissive' as const };
  graph.render(emSc, cam, { ...emOpts, cameraCut: true }); const emH1 = mRead(16, 12);
  graph.setTier('mobile');
  graph.render(darkSc, cam, { exposureEv: 0, passes: { agx: false } }); const mSwDark = mRead(16, 12);
  graph.render(darkSc, cam, emOpts); const mSwEm = mRead(16, 12);
  graph.setTier('high');
  graph.render(emSc, cam, { ...emOpts, cameraCut: true }); const emH2 = mRead(16, 12);
  const darkCheck = [mDark, mAgx0, mAgx1, mTrans, emH1, mSwDark, mSwEm, emH2];
  const mPts = () => [[0, 0], [31, 0], [0, 23], [31, 23], [16, 12]].map(([x, y]) => mRead(x!, y!));
  const vigOpts = { exposureEv: 0, passes: { gtao: false, ssr: false, bloom: false, agx: true } };
  const setTr = (on: boolean) => { darkM.transparent = on; darkM.opacity = on ? 0.5 : 1; darkM.needsUpdate = true; };
  const mFreshG = new AshfoxPostGraph(renderer, 'mobile');
  mFreshG.render(darkSc, cam, vigOpts); const mFreshOpq = mPts();
  setTr(true); mFreshG.render(darkSc, cam, { ...vigOpts, transparent: true }); const mFreshTr = mPts();
  mFreshG.dispose(); setTr(false);
  graph.render(darkSc, cam, { ...vigOpts, cameraCut: true }); const mHiBefore = mPts();
  graph.setTier('mobile');
  setTr(true); graph.render(darkSc, cam, { ...vigOpts, transparent: true }); const mSwTr = mPts();
  setTr(false); graph.render(darkSc, cam, vigOpts); const mSwOpq = mPts();
  graph.setTier('high');
  graph.render(darkSc, cam, { ...vigOpts, cameraCut: true }); const mHiAfter = mPts();
  const vigCheck = { mFreshOpq, mFreshTr, mHiBefore, mSwTr, mSwOpq, mHiAfter };
  const bgCol = new THREE.Color(0x345678), bgTex = new THREE.DataTexture(new Uint8Array([0, 0, 255, 255]), 1, 1); bgTex.needsUpdate = true;
  const cSc = new THREE.Scene(), cCnt = [0, 0, 0], cHostMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(0.2, 0.7, 0.1) });
  const cHost = new THREE.Mesh(new THREE.PlaneGeometry(2.4, 2.4), cHostMat);
  cHost.layers.enableAll();
  cSc.add(new THREE.Mesh(new THREE.PlaneGeometry(8, 8), new THREE.MeshBasicMaterial({ color: new THREE.Color(0.8, 0.2, 0.1) })).translateZ(-1));
  const cUi = new THREE.Mesh(new THREE.PlaneGeometry(1.2, 1.2), new THREE.MeshBasicMaterial({ color: new THREE.Color(50, 50, 50) }));
  const cShared = new THREE.Mesh(new THREE.PlaneGeometry(0.1, 0.1), cHostMat);
  cUi.position.set(0, 0.25, 1); cShared.position.set(0, 0.25, 0.5); cUi.userData.ashfoxUi = cShared.userData.ashfoxUi = true;
  [cHost, cUi, cShared].forEach((m, i) => { m.onBeforeRender = (r) => { if (!r.autoClear) cCnt[i] += 1; }; });
  cHost.add(cUi, cShared); cSc.add(cHost);
  const cont: unknown[] = [];
  for (const g of [graph, mGraph]) for (const bg of [bgCol, bgTex]) {
    cSc.background = bg; cUi.visible = cShared.visible = false;
    g.render(cSc, cam, { exposureEv: 0, passes: { gtao: false, ssr: false, bloom: false }, cameraCut: true });
    const ctrl = mRead(2, 2); cCnt.fill(0); cUi.visible = cShared.visible = true;
    g.render(cSc, cam, { exposureEv: 0, passes: { gtao: false, ssr: false, bloom: false }, cameraCut: true });
    cont.push([mRead(16, 12), mRead(2, 2), ctrl, [...cCnt], [cSc.background === bg, renderer.autoClear, renderer.shadowMap.autoUpdate, cam.layers.mask === 1, cHost.layers.mask === -1, cHost.visible, cUi.visible, cHostMat.visible]]);
  }
  cSc.background = bgCol; let cThrew = false;
  renderer.render = (sc, cm) => { if (sc === cSc && !renderer.autoClear) throw new Error('ui fail'); return origRender(sc, cm); };
  try { mGraph.render(cSc, cam, { exposureEv: 0 }); } catch { cThrew = true; } finally { renderer.render = origRender; }
  const cThrow = [cThrew, cSc.background === bgCol, renderer.autoClear, renderer.shadowMap.autoUpdate, cam.layers.mask === 1, cHost.layers.mask === -1, cHost.visible, cUi.visible, cHostMat.visible];
  mGraph.render(cSc, cam, { exposureEv: 0, passes: { gtao: false, ssr: false, bloom: false } });
  const cReuse = [mRead(16, 12), mRead(2, 2)]; bgTex.dispose();
  const mob = [mUiPx, mScenePx, mHiddenPx, mSceneNoUiPx, mCalls, mOk, [mFailThrew, mFailCalls, ...mSnap()], [mSt.tier, mSt.transientBytes, mSt.temporalBytes, mSt.targetAllocations, mSt.passesExecuted, mSt.exposureMode, mSt.exposureEv, mSt.taaActive]];
  mGraph.dispose();
  const mkGiFixture = (decodeChunk: Phase2VoxelGiProducer['decodeChunk']) => {
    const tex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1); tex.needsUpdate = true;
    const uploaded: string[] = []; const evicted: string[] = []; const freeSlots = [7, 6, 5, 4, 3, 2, 1, 0]; const slots = new Map<string, number>(); let props = 0;
    const gi: Phase2VoxelGiProducer = {
      atlasWidth: 8, atlasHeight: 8, estimatedBytes: 0, activeBrickCount: () => slots.size,
      getTextures: () => ({ shR: tex, shG: tex, shB: tex, geomOpacity: tex }), decodeChunk,
      uploadBrick(b) { const k = b.cx + ':' + b.cy + ':' + b.cz; uploaded.push(k); let s = slots.get(k); if (s === undefined) { s = freeSlots.pop() ?? -1; if (s >= 0) slots.set(k, s); } return s; },
      evictBrick(cx, cy, cz) { const k = cx + ':' + cy + ':' + cz; const s = slots.get(k); if (s === undefined) return false; slots.delete(k); freeSlots.push(s); evicted.push(k); return true; },
      propagate() { props += 1; }, setTier() {}, dispose() { tex.dispose(); slots.clear(); },
    };
    return { gi, uploaded, evicted, props: () => props };
  };
  const mkBrick = (cx: number): Phase2VoxelGiBrick => ({ cx, cy: 0, cz: 0, opacity: new Float32Array(1), transmittance: new Float32Array(1), skyVisibility: new Float32Array([1]), albedo: new Float32Array(3), shR: new Float32Array([1]), shG: new Float32Array([1]), shB: new Float32Array([1]) });
  const mkChunk = (cx: number, r: THREE.Object3D): Phase2VoxelGiChunkInput => ({ key: cx + '_0', cx, cz: 0, boundsMin: [cx * 8, 0, 0], boundsMax: [cx * 8 + 8, 8, 8], root: r, meta: { cx, cz: 0, boundsMin: [cx * 8, 0, 0], boundsMax: [cx * 8 + 8, 8, 8] }, worldMatrix: new THREE.Matrix4(), readBytes: async () => undefined });
  const giScene = new THREE.Scene(); const giMat = new THREE.ShaderMaterial({ uniforms: { uAshfoxGiPacked: { value: null }, uAshfoxGiReady: { value: 0 }, uAshfoxGiBrickKeys: { value: [] } } });
  giScene.add(new THREE.Mesh(new THREE.BoxGeometry(), giMat));
  const initialPrograms = renderer.info.programs!.length;
  const giNoProd = createPhase2FrameController({ root: giScene, renderer, tier: 'balanced' });
  await giNoProd.whenGiSettled(giScene); const giNoProdReady = giNoProd.giUniforms.uAshfoxGiReady.value;
  for (const separated of [false, true]) {
    for (let i = 0; i < 12; i++) {
      giNoProd.setTier('mobile');
      if (separated) await new Promise(requestAnimationFrame);
      giNoProd.setTier('balanced');
    }
    const tierError = gl.getError();
    if (tierError) throw new Error('GI tier change GL error ' + tierError);
  }
  const sunWarm = giNoProd.sunVisibility.prewarm(renderer, 64, 64);
  giNoProd.dispose();
  await sunWarm;
  const deadline = performance.now() + 5000;
  while (renderer.info.programs!.length > initialPrograms && performance.now() < deadline) await new Promise(requestAnimationFrame);
  const retiredPrograms = renderer.info.programs!.length - initialPrograms;
  const deferred = new Map<string, { res: (v: readonly Phase2VoxelGiBrick[]) => void; rej: (e: unknown) => void }[]>();
  const giFix = mkGiFixture((inp) => new Promise((res, rej) => { const list = deferred.get(inp.key) ?? []; list.push({ res, rej }); deferred.set(inp.key, list); }));
  const giCtrl = createPhase2FrameController({ root: giScene, renderer, tier: 'balanced' });
  giCtrl.registerVoxelGi(giFix.gi);
  for (let i = 7; i >= 0; i -= 1) giCtrl.onChunkCommit(mkChunk(i, giScene));
  let giDone = false; const giWait = giCtrl.whenGiSettled(giScene).then(() => { giDone = true; });
  await Promise.resolve(); const giPendingBefore = !giDone;
  for (let i = 7; i >= 0; i -= 1) deferred.get(i + '_0')![0]!.res([mkBrick(i)]);
  await giWait;
  const giProps1 = giFix.props(); giCtrl.syncGi(giScene); const giPropsAfter = giFix.props();
  const giKeys = giCtrl.giUniforms.uAshfoxGiBrickKeys.value.slice(0, 8).map((v) => [v.x, v.w]);
  const giBound = [giMat.uniforms.uAshfoxGiReady.value, giMat.uniforms.uAshfoxGiPacked.value !== null];
  const giFailErr = new Error('bad gi');
  giCtrl.onChunkCommit(mkChunk(0, giScene)); deferred.get('0_0')!.at(-1)!.rej(giFailErr);
  await Promise.resolve(); await Promise.resolve();
  let giCaught = ''; try { await giCtrl.whenGiSettled(giScene); } catch (err) { giCaught = (err as Error).message; }
  giCtrl.onChunkUnload('0_0'); await giCtrl.whenGiSettled(giScene);
  giCtrl.onChunkCommit(mkChunk(0, giScene)); const rep1 = deferred.get('0_0')!.at(-1)!;
  const repWait = giCtrl.whenGiSettled(giScene);
  giCtrl.onChunkCommit(mkChunk(0, giScene)); const rep2 = deferred.get('0_0')!.at(-1)!;
  rep1.rej(new Error('stale err')); rep1.res([mkBrick(9)]); await Promise.resolve();
  rep2.res([mkBrick(0)]); await repWait;
  const giStaleIgnored = !giFix.uploaded.includes('9:0:0') && giFix.gi.activeBrickCount() === 8;
  giCtrl.onChunkCommit(mkChunk(0, giScene)); const unloadWait = giCtrl.whenGiSettled(giScene);
  giCtrl.onChunkUnload('0_0'); await unloadWait;
  const giUnloadCount = giFix.gi.activeBrickCount();
  giCtrl.onChunkCommit(mkChunk(1, giScene)); const tierWait = giCtrl.whenGiSettled(giScene);
  giCtrl.setTier('mobile'); await tierWait;
  const giMobileReady = giCtrl.giUniforms.uAshfoxGiReady.value;
  giCtrl.dispose(); giFix.gi.dispose();
  const lateFix = mkGiFixture(async (inp) => [mkBrick(inp.cx)]);
  const lateChunks = [mkChunk(1, giScene), mkChunk(0, giScene)];
  const lateCtrl = createPhase2FrameController({ root: giScene, renderer, tier: 'balanced', getResidentChunks: () => lateChunks });
  lateCtrl.registerVoxelGi(lateFix.gi); await lateCtrl.whenGiSettled(giScene);
  const giLate = [lateFix.gi.activeBrickCount(), lateFix.uploaded[0]];
  lateCtrl.onChunkCommit(mkChunk(2, giScene)); const dispWait = lateCtrl.whenGiSettled(giScene);
  lateCtrl.dispose(); await dispWait; lateFix.gi.dispose(); giMat.dispose();
  const giRes = { retiredPrograms, giNoProdReady, giPendingBefore, giProps: [giProps1, giPropsAfter], giKeys, giUploaded: giFix.uploaded, giBound, giCaught, giStaleIgnored, giUnloadCount, giMobileReady, giLate };
  const cDef = new Map<string, { res: (v: readonly Phase2VoxelGiBrick[]) => void; rej: (e: unknown) => void }[]>();
  const cFix = mkGiFixture((inp) => new Promise((res, rej) => { const l = cDef.get(inp.key) ?? []; l.push({ res, rej }); cDef.set(inp.key, l); }));
  const cCtrl = createPhase2FrameController({ root: giScene, renderer, tier: 'balanced' });
  const keyCoords = (ctrl: typeof cCtrl, n: number) => ctrl.giUniforms.uAshfoxGiBrickKeys.value.slice(0, n).map((v) => v.x);
  cCtrl.registerVoxelGi(cFix.gi);
  for (let i = 0; i < 10; i += 1) cCtrl.onChunkCommit(mkChunk(i, giScene));
  const fillW = cCtrl.whenGiSettled(giScene);
  for (let i = 0; i < 8; i += 1) cDef.get(i + '_0')![0]!.res([mkBrick(i)]);
  for (const i of [9, 8]) cDef.get(i + '_0')![0]!.res([mkBrick(i)]);
  await fillW;
  const [cUpFull, cPrFull] = [cFix.uploaded.length, cFix.props()];
  cCtrl.syncGi(giScene); cCtrl.syncGi(giScene);
  const cNoRetry = cFix.uploaded.length === cUpFull && cFix.props() === cPrFull;
  cCtrl.onChunkUnload('9_0');
  cCtrl.onChunkCommit(mkChunk(10, giScene)); const repOld = cDef.get('10_0')!.at(-1)!;
  cCtrl.onChunkCommit(mkChunk(10, giScene)); const repNew = cDef.get('10_0')!.at(-1)!;
  repOld.res([mkBrick(99)]); repOld.rej(new Error('stale')); repNew.res([mkBrick(10)]);
  await cCtrl.whenGiSettled(giScene);
  cCtrl.onChunkUnload('0_0'); cDef.get('8_0')!.at(-1)!.res([mkBrick(8)]); await cCtrl.whenGiSettled(giScene);
  const cRec1 = [cFix.gi.activeBrickCount(), cCtrl.giUniforms.uAshfoxGiOrigin.value.w, keyCoords(cCtrl, 8)];
  cCtrl.onChunkUnload('1_0'); cDef.get('10_0')!.at(-1)!.res([mkBrick(10)]); await cCtrl.whenGiSettled(giScene);
  const cRec2 = [cFix.gi.activeBrickCount(), cCtrl.giUniforms.uAshfoxGiOrigin.value.w, keyCoords(cCtrl, 8), cFix.uploaded.includes('9:0:0') || cFix.uploaded.includes('99:0:0')];
  cCtrl.dispose(); cFix.gi.dispose();
  const [rPass, rCtrl] = [createThreeVoxelGiPass(renderer, 'balanced'), createPhase2FrameController({ root: giScene, renderer, tier: 'balanced' })];
  const [z1, o1, z3, o4] = [new Float32Array(1000), new Float32Array(1000).fill(1), new Float32Array(3000), new Float32Array(4000).fill(1)];
  rCtrl.registerVoxelGi(rPass);
  for (let i = 0; i < 65; i += 1) {
    const buf = encodeVoxelGiPayload(i, 0, [{ cx: i, cy: 0, cz: 0, cellScaleM: 1, boundsMin: [i * 8, 0, 0], boundsMax: [i * 8 + 8, 8, 8], valid: true, staticBounceExcluded: false, opacity: z1, transmittance: z1, skyVisibility: o1, albedo: z3, shR: o4, shG: o4, shB: o4 }]);
    rCtrl.onChunkCommit({ ...mkChunk(i, giScene), giBinPath: 'chunks/c_' + i + '_0.gi.bin', readBytes: async () => buf });
  }
  await rCtrl.whenGiSettled(giScene);
  const rFull = [rPass.activeBrickCount(), rCtrl.giUniforms.uAshfoxGiOrigin.value.w, keyCoords(rCtrl, 64).includes(64)];
  rCtrl.onChunkUnload('0_0'); await rCtrl.whenGiSettled(giScene);
  const rKeys = keyCoords(rCtrl, 64);
  const giCapRes = { cNoRetry, cRec1, cRec2, rFull, rAfter: [rPass.activeBrickCount(), rCtrl.giUniforms.uAshfoxGiOrigin.value.w, rKeys.includes(64), rKeys.includes(0)] };
  rCtrl.dispose(); rPass.dispose();
  const [mPass, mCtrl] = [createThreeVoxelGiPass(renderer, 'balanced'), createPhase2FrameController({ root: giScene, renderer, tier: 'balanced' })];
  const [mOp, mTr, mSky, mAlb, mShR, mShG, mShB] = [new Float32Array(1000).fill(0.25), new Float32Array(1000).fill(0.5), new Float32Array(1000).fill(0.8), new Float32Array(3000), new Float32Array(4000), new Float32Array(4000), new Float32Array(4000)];
  [mShR[555 * 4], mShG[555 * 4], mShB[555 * 4]] = [0.5, 0.25, 0.125];
  const mRt = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
  const mMat = new THREE.ShaderMaterial({ uniforms: { uT: { value: null }, uP: { value: new THREE.Vector2() } }, vertexShader: 'void main(){gl_Position=vec4(position.xy,0.,1.);}', fragmentShader: 'uniform sampler2D uT; uniform vec2 uP; void main(){gl_FragColor=texelFetch(uT,ivec2(uP),0);}', depthTest: false, depthWrite: false });
  const mMat3 = new THREE.ShaderMaterial({ glslVersion: THREE.GLSL3, uniforms: { uT: { value: null }, uP: { value: new THREE.Vector3() } }, vertexShader: 'void main(){gl_Position=vec4(position.xy,0.,1.);}', fragmentShader: 'precision highp float; precision highp sampler3D; uniform sampler3D uT; uniform vec3 uP; out vec4 o; void main(){o=texelFetch(uT,ivec3(uP),0);}', depthTest: false, depthWrite: false });
  const mQuadGeo = new THREE.PlaneGeometry(2, 2);
  const mQSc = new THREE.Scene().add(new THREE.Mesh(mQuadGeo, mMat)), mQSc3 = new THREE.Scene().add(new THREE.Mesh(mQuadGeo, mMat3)), mOrtho = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1), mBuf = new Uint16Array(4);
  const mReadTap = (sc: THREE.Scene) => { const prev = renderer.getRenderTarget(); renderer.setRenderTarget(mRt); origRender(sc, mOrtho); renderer.readRenderTargetPixels(mRt, 0, 0, 1, 1, mBuf); renderer.setRenderTarget(prev); return [...mBuf].map((v) => Number(THREE.DataUtils.fromHalfFloat(v).toFixed(4))); };
  const mTap = (tex: THREE.Texture, tx: number, ty: number) => { mMat.uniforms.uT!.value = tex; mMat.uniforms.uP!.value.set(tx, ty); return mReadTap(mQSc); };
  const mPack = (cx: number, px: number) => mTap(mCtrl.giUniforms.uAshfoxGiPacked.value!, ...mCtrl.resolveGiAtlasTexel(mPass.getBrickSlot(cx, 0, 0)!, px, 5, 5));
  const mSh = (cx: number, px: number) => { const o = mPass.getVolumeDiagnostics().originBrick; mMat3.uniforms.uT!.value = mPass.getTextures().shR; mMat3.uniforms.uP!.value.set((cx - o[0]!) * VOXEL_GI_BRICK_CORE + px - VOXEL_GI_BRICK_HALO, -o[1]! * VOXEL_GI_BRICK_CORE + 5 - VOXEL_GI_BRICK_HALO, -o[2]! * VOXEL_GI_BRICK_CORE + 5 - VOXEL_GI_BRICK_HALO); const p = mReadTap(mQSc3); return [p[0]!, p[1]!, p[2]!]; };
  const mLitSc = new THREE.Scene(), mLitMesh = new THREE.Mesh(new THREE.PlaneGeometry(8, 8), new THREE.MeshStandardMaterial({ color: 0x808080, roughness: 1, metalness: 0 }));
  mLitSc.add(mLitMesh, new THREE.DirectionalLight(0xffffff, 0.5).translateZ(5));
  const mCommit = (cx: number, ex: boolean) => { const buf = encodeVoxelGiPayload(cx, 0, [{ cx, cy: 0, cz: 0, cellScaleM: 1, boundsMin: [cx * 8, 0, 0], boundsMax: [cx * 8 + 8, 8, 8], valid: true, staticBounceExcluded: ex, opacity: mOp, transmittance: mTr, skyVisibility: mSky, albedo: mAlb, shR: mShR, shG: mShG, shB: mShB }]); mCtrl.onChunkCommit({ ...mkChunk(cx, giScene), giBinPath: 'chunks/c_' + cx + '_0.gi.bin', readBytes: async () => buf }); return buf; };
  const mLit = (cx: number, rdy: number) => { mLitMesh.position.set(cx * 8 + 4.5, 4.5, 4.5); cam.position.set(cx * 8 + 4.5, 4.5, 8); cam.lookAt(cx * 8 + 4.5, 4.5, 4.5); cam.updateMatrixWorld(true); const p = mCtrl.giUniforms.uAshfoxGiReady.value; mCtrl.giUniforms.uAshfoxGiReady.value = rdy; renderer.setRenderTarget(null); origRender(mLitSc, cam); mCtrl.giUniforms.uAshfoxGiReady.value = p; return mRead(16, 12); };
  const mDec = async (cx: number, ex: boolean) => { const buf = mCommit(cx, ex); return ((await mPass.decodeChunk({ ...mkChunk(cx, giScene), giBinPath: 'chunks/c_' + cx + '_0.gi.bin', readBytes: async () => buf })) as { bricks: { staticBounceExcluded: boolean }[] }).bricks[0]!.staticBounceExcluded; };
  mCtrl.registerVoxelGi(mPass);
  const d0 = await mDec(0, true); await mCtrl.whenGiSettled(mLitSc);
  const [cP, nP, cS, nS, lD, lT] = [mPack(0, 5), mPack(0, 4), mSh(0, 5), mSh(0, 4), mLit(0, 0), mLit(0, 1)];
  const mW = [renderer.info.memory.textures, renderer.info.memory.geometries, renderer.info.programs?.length ?? 0];
  const d1 = await mDec(1, false); await mCtrl.whenGiSettled(mLitSc);
  const mMix = [mPass.getBrickSlot(0, 0, 0)!, mPass.getBrickSlot(1, 0, 0)!, mPack(0, 5), mPack(1, 5), mPack(1, 4), mSh(1, 5), mSh(1, 4), mLit(1, 1)];
  mCtrl.onChunkUnload('0_0'); mCtrl.onChunkUnload('1_0'); await mCtrl.whenGiSettled(mLitSc);
  mCommit(2, true); mCommit(3, false); await mCtrl.whenGiSettled(mLitSc);
  const giMaskRes = [[d0, d1], [cP, nP, cS, nS, lD, lT], mMix, [mPass.getBrickSlot(2, 0, 0)!, mPass.getBrickSlot(3, 0, 0)!, mPack(2, 5), mPack(3, 5)], [renderer.info.memory.textures - mW[0]!, renderer.info.memory.geometries - mW[1]!, (renderer.info.programs?.length ?? 0) - mW[2]!]];
  cam.position.set(0, 1, 4); cam.lookAt(0, 0, 0); cam.updateMatrixWorld(true);
  mRt.dispose(); mMat.dispose(); mMat3.dispose(); mQuadGeo.dispose(); mLitMesh.geometry.dispose(); (mLitMesh.material as THREE.Material).dispose(); mCtrl.dispose(); mPass.dispose();
  const vgPass = createThreeVoxelGiPass(renderer, 'high');
  const vgCube = new THREE.WebGLCubeRenderTarget(4, { generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.NearestFilter, depthBuffer: false });
  const vgMesh = new THREE.Mesh(new THREE.PlaneGeometry(8, 8), new THREE.MeshBasicMaterial({ color: 0x00ff00, toneMapped: false }));
  const vgProbe = new THREE.Scene().add(vgMesh);
  const vgClear = renderer.getClearColor(new THREE.Color()), vgAlpha = renderer.getClearAlpha();
  const vgRes: [boolean[], string, number, boolean, number[], number[]][] = [];
  for (const [rt, face, mip, ac, mode] of [[vgCube, 3, 1, false, 'seed'], [vgCube, 3, 1, true, 'ch'], [vgCube, 3, 1, true, 'ok'], [null, 0, 0, false, 'ok']] as const) {
    renderer.setRenderTarget(vgCube, 0, 0); renderer.setClearColor(0xff0000, 1); renderer.clear();
    renderer.setRenderTarget(rt, face, mip); renderer.setClearColor(0x0000ff, 1); renderer.clear();
    renderer.autoClear = ac;
    const prevTex = vgPass.getTextures().shR;
    let calls = 0, restores = 0, err = '';
    const origSet = renderer.setRenderTarget.bind(renderer);
    renderer.setRenderTarget = (t, f, m) => { if (t === rt) restores += 1; return origSet(t, f, m); };
    renderer.render = (sc, cm) => { calls += 1; if ((mode === 'seed' && calls === 1) || (mode === 'ch' && calls === 5)) throw new Error(mode + ' fail'); return origRender(sc, cm); };
    try { vgPass.propagate(); } catch (e) { err = (e as Error).message; } finally { renderer.render = origRender; renderer.setRenderTarget = origSet; }
    const st = [renderer.getRenderTarget() === rt, renderer.getActiveCubeFace() === face, renderer.getActiveMipmapLevel() === mip, renderer.autoClear === ac];
    origRender(vgProbe, cam);
    const drawPx = mRead(0, 0);
    const f0Px = rt === vgCube ? (origSet(vgCube, 0, 0), mRead(0, 0)) : [];
    vgRes.push([st, err, restores, vgPass.getTextures().shR !== prevTex, drawPx, f0Px]);
  }
  const gbRt = new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType }), gbFb = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1); gbFb.needsUpdate = true;
  const gbPass = new PostGbufferPass(renderer, 'uniform mat4 uPrevModelMatrix; void main(){gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}', 'layout(location=0) out vec4 o; void main(){o=vec4(1.);}', gbFb, new THREE.Matrix4(), new THREE.Matrix4());
  const gbBg = new THREE.Color(0x112233), gbMat = new THREE.MeshStandardMaterial(), gbGeo = new THREE.PlaneGeometry(4, 4);
  const gbA = new THREE.Mesh(gbGeo, gbMat), gbB = new THREE.Mesh(gbGeo, gbMat), gbSc = new THREE.Scene(); gbSc.background = gbBg; gbSc.add(gbA, gbB);
  const gbSnap = () => [renderer.getRenderTarget(), renderer.getActiveCubeFace(), renderer.getActiveMipmapLevel(), renderer.autoClear, renderer.toneMapping, renderer.toneMappingExposure, gbSc.background === gbBg, gbA.material === gbMat && gbB.material === gbMat];
  renderer.setRenderTarget(vgCube, 3, 1); renderer.autoClear = false; renderer.toneMapping = 0; renderer.toneMappingExposure = 0;
  let rsErr = '', rsRet = -1, rsInner: unknown[] = [];
  try {
    withRenderState(renderer, () => {
      renderer.setRenderTarget(null, 0, 0); renderer.autoClear = true; renderer.toneMapping = THREE.ACESFilmicToneMapping; renderer.toneMappingExposure = 2; gbSc.background = null;
      rsRet = withRenderState(renderer, () => { renderer.setRenderTarget(gbRt); renderer.autoClear = false; return 0; }, gbSc);
      rsInner = [renderer.getRenderTarget(), renderer.getActiveCubeFace(), renderer.getActiveMipmapLevel(), renderer.autoClear, renderer.toneMapping, renderer.toneMappingExposure, gbSc.background];
      throw new Error('rs');
    }, gbSc);
  } catch (e) { rsErr = (e as Error).message; }
  const rsOut = gbSnap();
  const gbRes: unknown[] = [];
  for (const mode of ['ok', 'throw'] as const) {
    renderer.setRenderTarget(vgCube, 0, 0); renderer.setClearColor(0xff0000, 1); renderer.clear();
    renderer.setRenderTarget(vgCube, 3, 1); renderer.setClearColor(0x0000ff, 1); renderer.clear();
    renderer.autoClear = false; renderer.toneMapping = 0; renderer.toneMappingExposure = 0;
    let err = '';
    renderer.render = (sc, cm) => { if (mode === 'throw' && sc === gbSc) throw new Error('gb fail'); return origRender(sc, cm); };
    try { gbPass.render(gbRt, gbSc, cam, 0, 0, 0, 0, 0, 0, mode === 'ok'); } catch (e) { err = (e as Error).message; } finally { renderer.render = origRender; }
    const st = gbSnap(); origRender(vgProbe, cam); const act = mRead(0, 0); renderer.setRenderTarget(vgCube, 0, 0);
    gbRes.push([st[0] === vgCube, ...st.slice(1), err, act, mRead(0, 0)]);
  }
  gbRt.dispose(); gbFb.dispose(); gbGeo.dispose(); gbMat.dispose();
  renderer.setRenderTarget(null, 0, 0); renderer.setClearColor(vgClear, vgAlpha);
  renderer.toneMapping = THREE.NeutralToneMapping; renderer.toneMappingExposure = 1;
  vgPass.dispose(); vgCube.dispose(); vgMesh.geometry.dispose(); (vgMesh.material as THREE.Material).dispose();
  const velOpts = { taa: false, passes: { gtao: false, ssr: true, bloom: false, agx: false }, debugView: 'velocity' as const };
  const runVel = (shared: boolean) => {
    const vg = new AshfoxPostGraph(renderer, 'high'), vs = new THREE.Scene(), geo = new THREE.PlaneGeometry(1.5, 2.2);
    const mA = new THREE.MeshStandardMaterial({ color: 0x808080 }), mB = shared ? mA : new THREE.MeshStandardMaterial({ color: 0x808080 });
    const mC = new THREE.MeshStandardMaterial({ color: 0x808080 });
    const a = new THREE.Mesh(geo, mA), b = new THREE.Mesh(geo, mB), cb = [0, 0];
    a.position.set(-1, 0, 0); b.position.set(1, 0, 0); vs.add(a, b);
    a.onBeforeRender = () => { cb[0] += 1; }; b.onBeforeRender = () => { cb[1] += 1; };
    const snap = () => [mRead(8, 12), mRead(24, 12)];
    vg.render(vs, cam, { ...velOpts, cameraCut: true });
    const baseAlloc = vg.getStats().targetAllocations, baseProgs = renderer.info.programs?.length ?? 0;
    const frames: [number[], number[]][] = [];
    vg.render(vs, cam, velOpts); frames.push(snap());
    a.position.set(-0.92, 0.04, 0); vg.render(vs, cam, velOpts); frames.push(snap());
    vs.children.reverse(); b.position.set(1.08, 0.04, 0); vg.render(vs, cam, velOpts); frames.push(snap());
    a.position.set(-1, 0, 0); vg.render(vs, cam, { ...velOpts, cameraCut: true }); frames.push(snap());
    a.material = mC; a.position.set(-0.92, 0.04, 0); vg.render(vs, cam, velOpts); frames.push(snap());
    vg.render(vs, cam, { effectWeight: 0 });
    a.position.set(-1, 0, 0); vg.render(vs, cam, velOpts); frames.push(snap());
    let threw = false;
    renderer.render = (sc, cm) => { if (sc === vs) throw new Error('gbuf fail'); return origRender(sc, cm); };
    try { vg.render(vs, cam, velOpts); } catch { threw = true; } finally { renderer.render = origRender; }
    const res = {
      frames,
      ok: [a.material === mC && b.material === mB, threw && a.material === mC && b.material === mB, vg.getStats().targetAllocations - baseAlloc, (renderer.info.programs?.length ?? 0) - baseProgs, ...cb] as (boolean | number)[],
    };
    vg.dispose(); geo.dispose(); mA.dispose(); if (!shared) mB.dispose(); mC.dispose();
    return res;
  };
  const velRes: { frames: number[][][]; ok: (boolean | number)[] }[] = [runVel(true), runVel(false)];
  const aeRows = ${JSON.stringify([
    [6, -4, 4],
    [-6, -4, 4],
    [5, -1, 3],
    [2, 0.5, 0.5],
    [0, -4, 4],
  ])} as const;
  const aeGeo = new THREE.PlaneGeometry(8, 8), aeMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(0.02, 0.02, 0.02) });
  const aeSc = new THREE.Scene().add(new THREE.Mesh(aeGeo, aeMat));
  const aeRun = (ev: number, minEv: number, maxEv: number, gap = false) => {
    const out: number[][] = [];
    for (const [c, dt, cut] of [[0.02, 0.5, true], [4, 0.5, false], [4, 0.25, false], [4, 1 / 60, true]] as const) {
      aeMat.color.setRGB(c, c, c);
      graph.render(aeSc, cam, { effectWeight: gap && out.length < 2 ? 0 : 1, exposureMode: 'auto', autoExposure: { minEv, maxEv }, exposureEv: ev, taa: false, cameraCut: cut, dtSeconds: dt, passes: { gtao: false, ssr: false, bloom: false, agx: false } });
      const s = graph.readExposureState()!; out.push([s.adaptedEv, s.targetEv, s.exposureMul, s.prevExposureMul]);
    }
    return out;
  };
  const aeLive = aeRows.map(([ev, lo, hi]) => [ev, lo, hi, aeRun(ev, lo, hi), aeRun(Math.min(hi, Math.max(lo, ev)), lo, hi, true)]);
  const aeMan = [0, 1, 24].map((ev) => { aeMat.color.setScalar(ev === 24 ? 0.1 * 2 ** -24 : 0.1); graph.render(aeSc, cam, { exposureMode: 'manual', exposureEv: ev, taa: false, cameraCut: true, passes: { gtao: false, ssr: false, bloom: false, agx: false } }); const st = graph.getStats(); return [st.exposureMode, st.exposureEv, mRead(16, 12)[0]!]; });
  aeGeo.dispose(); aeMat.dispose();
  // W2-A semantic probes: wet G-buffer separation, contact AO no-halo, dual-source HDR bloom.
  const wgSc = new THREE.Scene(), wgGeo = new THREE.PlaneGeometry(1.1, 2.2).rotateX(-Math.PI / 2);
  const wgOrm = (g: number, a: number) => { const t = new THREE.DataTexture(new Uint8Array([255, g, 0, a]), 1, 1); t.needsUpdate = true; return t; };
  const wgLow = wgOrm(230, 20), wgHigh = wgOrm(230, 240);
  const lTex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1); lTex.colorSpace = THREE.SRGBColorSpace; lTex.needsUpdate = true;
  const wgMats = [
    new THREE.MeshStandardMaterial({ roughness: 0.9, roughnessMap: wgLow }),
    new THREE.MeshStandardMaterial({ roughness: 0.9, roughnessMap: wgLow }),
    new THREE.MeshStandardMaterial({ roughness: 0.9, roughnessMap: wgHigh }),
    new THREE.MeshStandardMaterial({ roughness: 0.2, alphaTest: 0.5, map: lTex }),
  ];
  const wgPos = [-1.8, -0.6, 0.6, 1.8];
  const wgMeshes = wgMats.map((m, i) => {
    const g = wgGeo.clone();
    const sky = i === 0 ? 0 : 1;
    g.setAttribute('_sky_edge', new THREE.BufferAttribute(new Float32Array(g.getAttribute('position').count * 4).fill(sky), 4));
    const mesh = new THREE.Mesh(g, m);
    mesh.position.set(wgPos[i]!, 0, 0);
    if (i === 3) mesh.userData.ashfoxRole = 'flora_ground';
    return mesh;
  });
  wgSc.add(...wgMeshes);
  const wgCam = new THREE.PerspectiveCamera(45, 32 / 24, 0.25, 100);
  wgCam.position.set(0, 4.5, 1.2); wgCam.lookAt(0, 0, 0); wgCam.updateMatrixWorld(true);
  graph.render(wgSc, wgCam, { surfaceWetness: 0.9, puddleCoverage: 0.95, cameraCut: true, taa: false, passes: { gtao: false, ssr: false, bloom: false, agx: false }, debugView: 'roughness' });
  const wgRough = [mRead(4, 12)[0]!, mRead(12, 12)[0]!, mRead(20, 12)[0]!, mRead(28, 12)[0]!];
  wgMeshes.forEach((m) => m.geometry.dispose()); wgMats.forEach((m) => m.dispose()); wgGeo.dispose(); wgLow.dispose(); wgHigh.dispose(); lTex.dispose();
  const aoSc = new THREE.Scene(), aoMat = new THREE.MeshStandardMaterial({ roughness: 0.9 });
  const aoFloor = new THREE.Mesh(new THREE.PlaneGeometry(16, 16).rotateX(-Math.PI / 2), aoMat); aoFloor.position.y = -0.5;
  const aoPost = new THREE.Mesh(new THREE.BoxGeometry(0.45, 2.2, 0.45), aoMat); aoPost.position.set(0, 0.6, 0.2);
  const aoWall = new THREE.Mesh(new THREE.PlaneGeometry(16, 8), aoMat); aoWall.position.set(0, 2, -3.5);
  aoSc.add(aoFloor, aoPost, aoWall);
  const aoCam = new THREE.PerspectiveCamera(50, 64 / 48, 0.25, 100);
  aoCam.position.set(0, 0.9, 4.2); aoCam.lookAt(0, 0.1, 0); aoCam.updateMatrixWorld(true);
  renderer.setSize(64, 48);
  graph.render(aoSc, aoCam, { cameraCut: true, taa: false, passes: { gtao: true, ssr: false, bloom: false, agx: false }, debugView: 'gtao' });
  const aoRes = [mRead(32, 14)[0]!, mRead(8, 14)[0]!, mRead(27, 30)[0]!];
  // #4673
  const revision = ${JSON.stringify(process.env.GITHUB_SHA ?? 'local')};
  // Manual exposure settles on the cut. Equal camera-linear energy at noon
  // and at +17.5 stops separates loss before fp16 storage from lost diffuse transport.
  const lamp = new THREE.PointLight(0xffffff);
  lamp.position.set(-1,1,0); aoSc.add(lamp);
  const probe = (exposureEv, intensity, gtao, bloom=false, ssr=false, cameraCut=true) => {
    lamp.intensity = intensity;
    graph.render(aoSc, aoCam, { exposureEv, cameraCut, taa:false, passes:{gtao, ssr, bloom, agx:false} });
  };
  const patch = (ev, power, bounce, cut=true, width=2) => {
    probe(ev,power,bounce,false,false,cut);
    const { scene, sceneLit } = (graph as any).pipe.targets;
    const buf = new Uint16Array(width*8);
    renderer.readRenderTargetPixels(bounce ? sceneLit : scene,38,8,width,2,buf);
    const red = [...buf.filter((_,i)=>i%4===0)].map(THREE.DataUtils.fromHalfFloat);
    ok(red.every(Number.isFinite),'Three cave '+[revision,ev,power,bounce,red]);
    return red;
  };
  const power=2**-17.5, noon=patch(0,1,false), cave=patch(17.5,power,false);
  const indirect=patch(17.5,power,true), dark=patch(17.5,0,true);
  ok(cave.every((v,i)=> v === noon[i] && v >= 2**-14 && indirect[i] > v && dark[i] === 0),
    'Three #4673 floor (38,8) 2x2 expected noon=cave>0, bounce>direct, dark=0 '+JSON.stringify({revision,noon,cave,indirect,dark}));
  // An odd-width lighting grid must keep the receiver lit across both phases and a cut.
  renderer.setSize(66,48);
  const oddDirect = patch(0,1,false,true,24);
  for (const cut of [true,false,false,true]) {
    const lit = patch(0,1,true,cut,24);
    ok(lit.every((v,i)=>v>=oddDirect[i]) && lit.some((v,i)=>v>oddDirect[i]), 'Lost diffuse bounce '+JSON.stringify({cut,oddDirect,lit}));
  }
  renderer.setSize(64,48);
  aoMat.roughness=.34;
  const bulb = new THREE.Mesh(new THREE.BoxGeometry(.25,.25,.25), new THREE.MeshStandardMaterial({emissive:0xffffff,emissiveIntensity:16}));
  bulb.position.set(-1,1,-2); aoSc.add(bulb);
  // Three-pixel neighbours clear the 2x2 reflection footprint. Two clean WebGL2 passes:
  // SwiftShader peak/delta 5/9, Metal 13/9. Unfiltered GGX hit 117/139.
  for (const bloom of [false,true]) {
    let prev;
    for(const x of [0,.04,.08]){
      aoCam.position.x=x; aoCam.updateMatrixWorld(); probe(0, .3,false,bloom,true);
      const p=new Uint8Array(64*48*4); gl.readPixels(0,0,64,48,gl.RGBA,gl.UNSIGNED_BYTE,p);
      const region=Array.from({length:24*12},(_,i)=>4*(5+i%24+64*(3+Math.floor(i/24))));
      const excess=region.map(i=>p[i]-Math.max(p[i-12],p[i+12],p[i-768],p[i+768]));
      const delta=prev?Math.max(...excess.map((v,i)=>v-prev[i])):0; prev=excess;
      const peak=Math.max(...excess);
      ok(peak<=13 && delta<=9 && region.some(i=>p[i]>0),'Three floor expected peak<=13 delta<=9 '+
        JSON.stringify({revision,bloom,x,peak,delta,crop:region.map(i=>p[i])}));
    }
  }
  bulb.geometry.dispose();bulb.material.dispose();
  aoFloor.geometry.dispose(); aoPost.geometry.dispose(); aoWall.geometry.dispose(); aoMat.dispose();
  const hbSc = new THREE.Scene();
  const hbGeo = new THREE.PlaneGeometry(0.8, 0.8), hbMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(4, 3, 1.5), toneMapped: false });
  hbSc.add(new THREE.Mesh(hbGeo, hbMat));
  const hbCam = new THREE.PerspectiveCamera(45, 4 / 3, 0.25, 100); hbCam.position.set(0, 0, 5); hbCam.lookAt(0, 0, 0); hbCam.updateMatrixWorld(true);
  const hbRead = (w: number, h: number, passes: number) => {
    renderer.setSize(w, h);
    graph.render(hbSc, hbCam, { cameraCut: true, taa: false, passes: { gtao: false, ssr: false, bloom: true, agx: false }, debugView: 'bloom' });
    eq(graph.getStats().passesExecuted, passes, 'Short bloom pyramid');
    return [mRead(Math.floor(w * 0.5), Math.floor(h * 0.5))[0]!, mRead(Math.floor(w * 0.62), Math.floor(h * 0.5))[0]!];
  };
  const hbRes = [hbRead(64, 48, 12), hbRead(128, 96, 14)];
  const glareCam = new THREE.PerspectiveCamera(90, 4 / 3, 0.1, 200);
  glareCam.position.z = 96; hbSc.background = new THREE.Color(0);
  const stripe = new THREE.Mesh(hbGeo, new THREE.MeshBasicMaterial({ color: new THREE.Color().setScalar(0.25) }));
  stripe.position.x = 24; stripe.scale.set(5, 20, 1); hbSc.add(stripe);
  renderer.setSize(256, 192);
  for (const [width, peak, shift] of [[4, 12, 0], [16, 0.75, 0], [4, 18000, 0], [4, 18000, 0.75], [16, 12, 0], [512, 1.5, 0], [512, 18000, 0]]) {
    stripe.visible = width < 256;
    hbSc.children[0].scale.setScalar(width / 0.8);
    hbSc.children[0].position.x = shift;
    hbMat.color.setScalar(peak);
    const opts = { exposureEv: 0, cameraCut: true, taa: false, passes: { gtao: false, ssr: false, bloom: true, agx: false } };
    graph.render(hbSc, glareCam, { ...opts, debugView: 'bloom' });
    const radial = [0, 6, 12, 20, 32].map(x => mRead(128 + x, 96)[0]);
    graph.render(hbSc, glareCam, opts);
    eq(graph.getStats().passesExecuted, 16, 'Full bloom pyramid');
    const pixels = new Uint8Array(256 * 192 * 4);
    gl.readPixels(0, 0, 256, 192, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    hbRes.push([...radial, pixels.filter((v, i) => !(i % 4) && v === 255).length, mRead(152, 96)[0] - mRead(103, 96)[0]]);
  }
  stripe.material.dispose();
  hbGeo.dispose(); hbMat.dispose(); renderer.setSize(32, 24);
  // #3202: packed terrain basin potential in real WebGL2 MRT material attachment.
  const bPass = new PostGbufferPass(renderer, postGlsl.split('// @section gbufferVert')[1]!.split('// @section gbufferFrag')[0]!, postGlsl.split('// @section postCore')[1]!.split('// @section quadVert')[0]! + '\\n' + postGlsl.split('// @section gbufferFrag')[1]!.split('// @section gtaoFrag')[0]!, (() => { const t = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1); t.needsUpdate = true; return t; })(), new THREE.Matrix4(), new THREE.Matrix4());
  const bRt = new THREE.WebGLRenderTarget(16, 4, { count: 4, type: THREE.UnsignedByteType, format: THREE.RGBAFormat });
  const bNormD = new Uint8Array([128,128,255,255, 128,128,255,0, 128,128,255,255, 128,128,255,255, 128,128,255,255, 128,128,255,0, 128,128,255,255, 128,128,255,255]);
  const bOrmD = new Uint8Array([255,230,0,13, 255,230,0,13, 255,230,0,13, 255,230,0,13, 255,230,0,13, 255,230,0,13, 255,230,0,13, 255,230,0,13]);
  const mkT = (d: Uint8Array, w: number, h: number) => { const t = new THREE.DataTexture(d, w, h); t.minFilter = t.magFilter = THREE.NearestFilter; t.needsUpdate = true; return t; };
  const bNorm = mkT(bNormD, 4, 2), bOrm = mkT(bOrmD, 4, 2);
  let bBorrowedDisp = 0; [bNorm, bOrm].forEach((t) => t.addEventListener('dispose', () => { bBorrowedDisp += 1; }));
  const bArrN = new THREE.DataArrayTexture(new Uint8Array([128,128,255,255, 128,128,255,0, 128,128,255,255, 128,128,255,0, 128,128,255,255, 128,128,255,255, 128,128,255,255, 128,128,255,255]), 2, 2, 2);
  const bArrO = new THREE.DataArrayTexture(new Uint8Array(32).fill(13).map((v, i) => (i % 4 === 0 ? 255 : i % 4 === 1 ? 230 : i % 4 === 2 ? 0 : v)), 2, 2, 2);
  bArrN.minFilter = bArrN.magFilter = bArrO.minFilter = bArrO.magFilter = THREE.NearestFilter; bArrN.needsUpdate = bArrO.needsUpdate = true;
  [bArrN, bArrO].forEach((t) => t.addEventListener('dispose', () => { bBorrowedDisp += 1; }));
  const bMeta = { cols: 2, rows: 1, tilePx: 2, layerCount: 2, uvScale: 1, atlasVersion: 2, layers: [{ wet: true, porosity: 0.25, patchScaleM: 0 }, { wet: false, porosity: 0.25, patchScaleM: 0 }] };
  const bMat = new THREE.MeshStandardMaterial({ roughness: 1, metalness: 0, normalMap: bNorm, roughnessMap: bOrm, userData: { ashfoxTerrainArray: bMeta } });
  const bGeo = (layer: number, sky: number, horiz = true) => { const g = new THREE.PlaneGeometry(4, 4); if (horiz) g.rotateX(-Math.PI / 2); const n = g.getAttribute('position').count; g.setAttribute('uv1', new THREE.BufferAttribute(new Float32Array(n * 2).map((_, i) => (i % 2 ? layer / 255 : 0)), 2)); g.setAttribute('_sky_edge', new THREE.BufferAttribute(new Float32Array(n * 4).fill(sky), 4)); return g; };
  const bCam = new THREE.OrthographicCamera(-2, 2, 2, -2, 0.1, 10); bCam.position.set(0, 4, 0); bCam.lookAt(0, 0, 0); bCam.updateMatrixWorld(true);
  const bVCam = new THREE.OrthographicCamera(-2, 2, 2, -2, 0.1, 10); bVCam.position.set(0, 0, 4); bVCam.lookAt(0, 0, 0); bVCam.updateMatrixWorld(true);
  const bReadMat = (m: THREE.Mesh, w: number, p: number, root?: THREE.Group, cam: THREE.Camera = bCam) => { const sc = new THREE.Scene(); if (root) { root.add(m); sc.add(root); } else sc.add(m); bPass.render(bRt, sc, cam, w, p, 0, 0, 0, 0, true); const buf = new Uint8Array(16 * 4 * 4); gl.bindFramebuffer(gl.FRAMEBUFFER, renderer.properties.get(bRt).__webglFramebuffer); gl.readBuffer(gl.COLOR_ATTACHMENT1); gl.readPixels(0, 0, 16, 4, gl.RGBA, gl.UNSIGNED_BYTE, buf); gl.readBuffer(gl.COLOR_ATTACHMENT0); gl.bindFramebuffer(gl.FRAMEBUFFER, null); const px = (x: number) => [...buf.slice((2 * 16 + x) * 4, (2 * 16 + x) * 4 + 4)]; return [px(3), px(12)]; };
  const bM0 = new THREE.Mesh(bGeo(0, 1), bMat), bMS = new THREE.Mesh(bGeo(0, 0), bMat), bM1 = new THREE.Mesh(bGeo(1, 1), bMat), bMV = new THREE.Mesh(bGeo(0, 1, false), bMat);
  const bWet = bReadMat(bM0, 0.9, 0.9), bDry = bReadMat(bM0, 0, 0.9), bSh = bReadMat(bMS, 0.9, 0.9), bOff = bReadMat(bM1, 0.9, 0.9), bVert = bReadMat(bMV, 0.9, 0.9, undefined, bVCam);
  const bOwnerMat = new THREE.MeshStandardMaterial({ roughness: 1, metalness: 0, userData: { ashfoxTerrainArray: bMeta } });
  const bRoot = new THREE.Group(); bRoot.userData.__ashfoxArrCache = new Map([['terrain_normal|2|2|2|0', bArrN], ['terrain_ormh|2|2|2|0', bArrO]]);
  const bArr = bReadMat(new THREE.Mesh(bGeo(0, 1), bOwnerMat), 0.9, 0.9, bRoot);
  const bSlots = (v: THREE.Vector4) => ({ value: WATER_BODY_KINDS.map((_, i) => i === 1 ? v : new THREE.Vector4()) });
  const bWatMat = new THREE.ShaderMaterial({ uniforms: { uBodyWaves: bSlots(new THREE.Vector4(10, 0.2, 0, 0)), uBodyMotion: bSlots(new THREE.Vector4(1, 0, 0.065, 0)), uBodyFoamColor: bSlots(new THREE.Vector4(1, 1, 1, 0.06)) }, vertexShader: 'void main(){gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}', fragmentShader: 'void main(){gl_FragColor=vec4(0.);}' });
  const bWatM = new THREE.Mesh(bGeo(1, 1), bWatMat); bWatM.userData.ashfoxRole = 'water';
  const bWat = bReadMat(bWatM, 0.9, 0.9)[0]!;
  const bOrd = bReadMat(new THREE.Mesh(new THREE.PlaneGeometry(4, 4).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ roughness: 0.9, normalMap: bNorm })), 0.9, 0)[0]!;
  // N3: film grade luminance chroma, two-world isolation, wet floor via shared bPass/bRt.
  const fmSc = new THREE.Scene(), fmGeo = new THREE.PlaneGeometry(1, 4), fmCam = new THREE.OrthographicCamera(-2, 2, 1, -1, 0.1, 10); fmCam.position.z = 5;
  const fmMats = [[0, 0, 0], [0.05, 0.022, 0.006], [0.45, 0.2, 0.05], [4.5, 2, 0.5]].map((c, i) => {
    const m = new THREE.MeshBasicMaterial({ color: new THREE.Color(c[0]!, c[1]!, c[2]!), toneMapped: false }), mesh = new THREE.Mesh(fmGeo, m);
    mesh.position.x = i - 1.5; fmSc.add(mesh); return m;
  });
  const fmRead = (g: AshfoxPostGraph, filmGrade?: Record<string, unknown>) => {
    renderer.setSize(32, 8);
    g.render(fmSc, fmCam, { cameraCut: true, taa: false, passes: { gtao: false, ssr: false, bloom: false, agx: true }, ...(filmGrade ? { filmGrade } : {}) });
    return [4, 12, 20, 28].map((x) => mRead(x, 4));
  };
  const gA = new AshfoxPostGraph(renderer, 'high'), gB = new AshfoxPostGraph(renderer, 'high');
  const filmRes = Object.fromEntries(([['def', graph], ['auth', graph, { saturation: 0.5, shadowFade: 0.65, highlightFade: 0.55 }], ['rst', graph], ['isoA', gA, { saturation: 0 }], ['isoB', gB, { saturation: 1.5 }], ['isoA2', gA, { saturation: 0 }]] as const).map(([k, g, fg]) => [k, fmRead(g, fg)]));
  gA.dispose(); gB.dispose(); fmMats.forEach((m) => m.dispose()); fmGeo.dispose(); renderer.setSize(32, 24);
  const wetFloors = [0, 0.12, 0.35].map((floor) => {
    const m = new THREE.MeshStandardMaterial({ roughness: 1, metalness: 0, normalMap: bNorm, roughnessMap: bOrm, userData: { ashfoxTerrainArray: { ...bMeta, layers: bMeta.layers.map(l => ({ ...l, wetRoughnessFloor: floor })) } } }), mesh = new THREE.Mesh(bGeo(0, 1), m);
    const out = bReadMat(mesh, 0.9, 0.9); mesh.geometry.dispose(); m.dispose(); return [out[0]![0]!, out[1]![0]!];
  });
  const noonRoot = new THREE.Group(), noonScene = new THREE.Scene().add(noonRoot, bM0, bMV);
  noonRoot.userData.worldMeta = worldMeta;
  bMV.position.set(0, 2, -2); bMat.roughness = .16;
  const daylight = createAshfoxWorldAtmosphere(noonScene, renderer);
  daylight.attach(noonRoot, cam); daylight.setEnabled(true); daylight.updateStill(cam);
  graph.render(noonScene, cam, { surfaceWetness: 1, puddleCoverage: 1, cameraCut: true, exposureEv: -3,
    taa: false, passes: { gtao: false, ssr: true, bloom: false, agx: false } });
  // Same daylight and reflected wall, with a pooled film only on the left half of the tile.
  const film = mRead(12, 12)[0]!, reflection = mRead(22, 12)[0]!;
  daylight.dispose();
  ok(Math.abs(film - 124) <= 1 && Math.abs(reflection - 145) <= 1,
    'Noon floor red channel, film and screen reflection: ' + [film, reflection]);
  const bTexBeforeDisp = renderer.info.memory.textures;
  bPass.dispose();
  const bTexAfterDisp = renderer.info.memory.textures;
  const basinRes = { wet: bWet, dry: bDry, sh: bSh, off: bOff, vert: bVert, arr: bArr, wat: bWat, ord: bOrd, borrowedDisp: bBorrowedDisp, ownedReleased: bTexBeforeDisp - bTexAfterDisp };
  [bM0, bMS, bM1, bMV, bWatM].forEach((m) => m.geometry.dispose()); bMat.dispose(); bOwnerMat.dispose(); bWatMat.dispose(); bNorm.dispose(); bOrm.dispose(); bArrN.dispose(); bArrO.dispose(); bRt.dispose();
  const maxSamplers = gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS) as number;
  const sampTypes = [gl.SAMPLER_2D, gl.SAMPLER_2D_SHADOW, gl.SAMPLER_2D_ARRAY, gl.SAMPLER_2D_ARRAY_SHADOW, gl.SAMPLER_3D, gl.SAMPLER_CUBE, gl.SAMPLER_CUBE_SHADOW];
  const progSamplers = (mat: THREE.ShaderMaterial) => {
    const p = (renderer.properties.get(mat) as any)?.currentProgram?.program as WebGLProgram | undefined;
    if (!p) return -1;
    let n = 0;
    for (let i = 0, c = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i < c; i++) {
      const info = gl.getActiveUniform(p, i);
      if (info && sampTypes.includes(info.type)) n += info.size;
    }
    return n;
  };
  const v1Samplers = {
    max: maxSamplers,
    composite: progSamplers((graph as any).pipe.mats.composite),
    ssr: progSamplers((graph as any).pipe.mats.ssr),
    slTrace: progSamplers((graph as any).pipe.screenLighting.traceMat),
  };
  const a1Sc = new THREE.Scene(), a1Geo = new THREE.PlaneGeometry(2, 2), a1Cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10); a1Cam.position.z = 5;
  const a1M = new THREE.MeshBasicMaterial({ color: new THREE.Color(0.18, 0.18, 0.18), toneMapped: false }); a1Sc.add(new THREE.Mesh(a1Geo, a1M));
  const a1Read = (c: number | [number, number, number], ev: number, dbg: 'final' | 'bloom') => {
    if (typeof c === 'number') a1M.color.setRGB(c, c, c);
    else a1M.color.setRGB(...c);
    graph.render(a1Sc, a1Cam, { exposureEv: ev, cameraCut: true, taa: false, passes: { gtao: false, ssr: false, bloom: dbg === 'bloom', agx: dbg === 'final' }, debugView: dbg, filmGrade: { saturation: 1, shadowFade: 0, highlightFade: 0 } });
    return mRead(16, 12);
  };
  const highlights = ([[1.38, 2.13, 2.92], [2.1, 2.17, 2.25], [3.81, 3.35, 1.82]] as const)
    .map(rgb => a1Read([...rgb], 4, 'final'));
  const direct = new THREE.MeshStandardMaterial({ color: 0x888888 });
  const key = new THREE.DirectionalLight(0xffffff, 2); key.position.set(0,0,1);
  lamp.position.copy(key.position);
  const directScene = new THREE.Scene().add(new THREE.Mesh(a1Geo, direct), key, lamp);
  const lit = [false, true, true, false].map((gtao, i) => {
    key.visible = i === 3; lamp.intensity = i < 2 ? 2 : 0;
    graph.render(directScene, i === 1 ? a1Cam.clone() : a1Cam, { exposureEv: i === 2 ? 17.5 : 0, taa: true, passes: { gtao, ssr: false, bloom: false, agx: false } });
    return mRead(16,12)[0]!;
  });
  direct.dispose();
  const a1Probe = { lit, highlights, ramp: [a1Read(0.18, 0, 'final')[0]!, a1Read(1, 0, 'final')[0]!, a1Read(16, 0, 'final')[0]!], bl: [a1Read(0.95, 0, 'bloom')[0]!, a1Read(0.48, 1, 'bloom')[0]!, a1Read(2, 0, 'bloom')[0]!], bloomSamplers: progSamplers((graph as any).pipe.mats.bloomExtract) };
  a1Geo.dispose(); a1M.dispose();
  // #3512: prewarm write masks, retired cube ownership, producer/hook generation, loss/restore & budgets.
  const pwRes = await (async () => {
    const oComp = renderer.compile.bind(renderer), oRen = renderer.render.bind(renderer), oSetRt = renderer.setRenderTarget.bind(renderer), oFbo = gl.createFramebuffer.bind(gl), oTex = gl.texImage2D.bind(gl);
    const [oGet, oEn, oChk] = [gl.getParameter.bind(gl), gl.isEnabled.bind(gl), gl.checkFramebufferStatus.bind(gl)], prevSm = [renderer.shadowMap.enabled, renderer.shadowMap.type] as const;
    renderer.shadowMap.enabled = true; renderer.shadowMap.type = THREE.BasicShadowMap;
    const mkP = (budget: number) => {
      const sc = new THREE.Scene(), pl = new THREE.PointLight(0xffffff, 80, 20), geo = new THREE.BoxGeometry(1, 2, 2), mat = new THREE.MeshStandardMaterial(); pl.shadow.mapSize.set(32, 32);
      const a = new THREE.Mesh(geo, mat), b = new THREE.Mesh(geo, mat); a.castShadow = b.castShadow = true; a.position.set(1.2, 0, 0); b.position.set(2.4, 0, 0); sc.add(pl, a, b);
      const ctrl = createWorldPointShadows(budget); ctrl.attach(sc); ctrl.select(pl, true); ctrl.advance(); ctrl.renderShadows(renderer, sc, cam);
      return { sc, pl, a, geo, mat, ctrl, cube: pl.shadow.map as THREE.WebGLCubeRenderTarget, hook: sc.userData.__ashfoxPointShadowPrewarm as (r: THREE.WebGLRenderer, c: THREE.Camera) => Promise<void> };
    };
    const [p1, p2, p3] = [mkP(1), mkP(6), mkP(1)];
    const pRt = new THREE.WebGLRenderTarget(1, 1), pBuf = new Uint8Array(4), pR = new THREE.ShaderMaterial({ uniforms: { uC: { value: p1.cube.depthTexture } }, vertexShader: 'void main(){gl_Position=vec4(position.xy,0.,1.);}', fragmentShader: 'uniform samplerCube uC; void main(){float d=textureCube(uC,vec3(1.,0.,0.)).r;gl_FragColor=vec4(d,d,d,1.);}' });
    const pRS = new THREE.Scene().add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), pR)), pRC = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    const readF0 = (c: THREE.WebGLCubeRenderTarget) => (pR.uniforms.uC!.value = c.depthTexture, oSetRt(pRt), oRen(pRS, pRC), renderer.readRenderTargetPixels(pRt, 0, 0, 1, 1, pBuf), oSetRt(null), pBuf[0]!);
    oSetRt(p1.cube, 0); gl.clearBufferfv(gl.DEPTH, 0, [0.99]); const f0Before = readF0(p1.cube); await p1.hook(renderer, cam); const f0AfterWarm = readF0(p1.cube);
    renderer.render = () => { throw new Error('warm-p'); };
    let pThrew = false; try { await p2.hook(renderer, cam); } catch { pThrew = true; }
    renderer.render = oRen; p2.a.position.set(1.25, 0, 0); p2.ctrl.advance(); oSetRt(p2.cube, 0); gl.clearBufferfv(gl.DEPTH, 0, [0.99]); p2.ctrl.renderShadows(renderer, p2.sc, cam); const f0AfterNorm = readF0(p2.cube);
    const lp = p3.hook(renderer, cam); p3.ctrl.replaceSource(p3.pl);
    let deadBinds = 0, deadAllocs = 0, deadDraws = 0;
    renderer.setRenderTarget = ((t: unknown, f?: number, m?: number) => (t === p3.cube && (deadBinds += 1), oSetRt(t as THREE.WebGLRenderTarget | null, f, m))) as never;
    gl.createFramebuffer = () => (deadAllocs += 1, oFbo()); gl.texImage2D = ((...a: unknown[]) => (deadAllocs += 1, (oTex as (...x: unknown[]) => unknown)(...a))) as never;
    renderer.render = ((sc: THREE.Scene, cm: THREE.Camera) => (renderer.getRenderTarget() === p3.cube && (deadDraws += 1), oRen(sc, cm))) as never;
    await lp; const deadHas = renderer.properties.has(p3.cube);
    renderer.setRenderTarget = oSetRt; gl.createFramebuffer = oFbo; gl.texImage2D = oTex; renderer.render = oRen;
    for (const p of [p1, p2, p3]) { p.ctrl.dispose(); p.pl.dispose(); p.geo.dispose(); p.mat.dispose(); } pR.dispose(); pRt.dispose();
    const wSc = new THREE.Scene(), wRoot = new THREE.Group(), wet = new WetnessController({ rainIntensity: 1, surfaceWetness: 1, puddleCoverage: 1 }), wCam = new THREE.PerspectiveCamera(60, 1, 0.1, 50);
    const wSun = new THREE.DirectionalLight(); wSun.castShadow = true; wSc.add(wSun);
    wSc.add(wRoot); wCam.position.set(0, 0, 1); wCam.lookAt(0, 0, -10); wCam.updateMatrixWorld(true);
    const wCtrl = createWorldWeatherController(wRoot, { wetness: wet, quality: 'high' }); wCtrl.update(0.1, weatherTint, { x: 0, z: 0 }, wCam, new THREE.Color(1, 1, 1), 'rain');
    const wMat = (wCtrl.group.getObjectByName('ashfoxWorldWeather_precip') as THREE.Mesh).material as THREE.ShaderMaterial, wRt = new THREE.WebGLRenderTarget(16, 16), wPx = new Uint8Array(1024);
    (wMat.uniforms.uVolumeOrigin!.value as THREE.Vector3).set(-5, -5, -15); (wMat.uniforms.uVolumeSize!.value as THREE.Vector3).set(10, 10, 10); (wMat.uniforms.uSize!.value as THREE.Vector2).set(40, 40); wMat.uniforms.uMode!.value = wMat.uniforms.uAlpha!.value = wMat.uniforms.uIntensity!.value = 1;
    const wClear = () => (oSetRt(wRt), renderer.setClearColor(new THREE.Color(0.5, 0.125, 0.25), 1), renderer.clear(true, true, false));
    const wDiff = (ref: number[]) => { oSetRt(wRt); renderer.readRenderTargetPixels(wRt, 0, 0, 16, 16, wPx); let n = 0; for (let i = 0; i < wPx.length; i += 4) if (wPx[i] !== ref[0] || wPx[i + 1] !== ref[1] || wPx[i + 2] !== ref[2]) n += 1; return n; };
    wClear(); renderer.readRenderTargetPixels(wRt, 0, 0, 16, 16, wPx); const wRef = [wPx[0]!, wPx[1]!, wPx[2]!];
    renderer.autoClear = false; oSetRt(wRt); oRen(wSc, wCam); renderer.autoClear = true; const wNormChanged = wDiff(wRef);
    const weatherPrograms = renderer.info.programs!.length;
    wClear(); oSetRt(wRt); await wCtrl.prewarm(renderer, wCam, wSc); const wWarmChanged = wDiff(wRef);
    if (renderer.info.programs!.length !== weatherPrograms) throw new Error("Weather prewarm linked a second variant after drawing rain");
    wSun.dispose(); wSc.remove(wSun);
    const wCtrl2 = createWorldWeatherController(new THREE.Group(), { wetness: wet, quality: 'high' }); wCtrl2.update(0.1, weatherTint, { x: 0, z: 0 }, wCam, new THREE.Color(1, 1, 1), 'rain');
    renderer.render = () => { throw new Error('warm-w'); };
    let wThrew = false; try { oSetRt(wRt); await wCtrl2.prewarm(renderer, wCam, wSc); } catch { wThrew = true; }
    renderer.render = oRen;
    const wStaleP = wCtrl2.prewarm(renderer, wCam, wSc);
    renderer.shadowMap.type = THREE.PCFShadowMap; await wCtrl2.prewarm(renderer, wCam, wSc);
    await wStaleP; await wCtrl2.prewarm(renderer, wCam, wSc);
    renderer.shadowMap.type = THREE.BasicShadowMap; oSetRt(null);
    const wMat2 = (wCtrl2.group.getObjectByName('ashfoxWorldWeather_precip') as THREE.Mesh).material as THREE.ShaderMaterial;
    const wMaskOk = wMat.colorWrite && !wMat.depthWrite, wThrowOk = wThrew && wMat2.colorWrite && !wMat2.depthWrite;
    wCtrl2.dispose(); wCtrl.dispose(); wRt.dispose();
    // Hold both first submissions through a rejected second link on the same materials.
    const has = renderer.extensions.has.bind(renderer.extensions), wait = gl.clientWaitSync.bind(gl), fence = gl.fenceSync.bind(gl);
    const getContext = renderer.getContext;
    const other = new Proxy(gl, { get(g, k) { const v = Reflect.get(g, k); return typeof v === 'function' ? v.bind(g) : v; } });
    for (const fail of [false, true]) {
      const p = mkP(1), weather = createWorldWeatherController(wRoot, { wetness: wet, quality: 'high' });
      const warm = () => [p.hook(renderer, cam), weather.prewarm(renderer, wCam, wSc)];
      const scenes: THREE.Object3D[] = [], target = renderer.getRenderTarget();
      renderer.compile = (...args) => { scenes.push(args[0]); return oComp(...args); };
      renderer.extensions.has = name => name !== 'KHR_parallel_shader_compile' && has(name);
      const stale = warm();
      renderer.getContext = () => other;
      if (fail) gl.clientWaitSync = () => gl.WAIT_FAILED;
      let draws = 0;
      renderer.render = (...args) => { draws++; oRen(...args); };
      await Promise.all(stale);
      eq(draws, 0, 'retired context draws'); eq(renderer.getRenderTarget(), target, 'live target');
      ok(scenes.every(s => !s.children.length), 'released warm scenes');
      gl.clientWaitSync = wait; renderer.extensions.has = has; renderer.render = oRen;
      p.ctrl.advance(); p.ctrl.renderShadows(renderer, p.sc, cam);
      scenes.length = 0;
      await Promise.all([...warm(), ...warm()]); await Promise.all(warm());
      eq(scenes.length, 2, 'one replacement compile per hook');
      renderer.getContext = getContext; renderer.compile = oComp;
      p.ctrl.dispose(); weather.dispose(); p.pl.dispose(); p.geo.dispose(); p.mat.dispose();
    }
    for (const pending of [true, false]) {
      const p = mkP(1), weather = createWorldWeatherController(wRoot, { wetness: wet, quality: 'high' });
      const warm = () => [p.hook(renderer, cam), weather.prewarm(renderer, wCam, wSc)];
      const releases = new Map<THREE.Material, number>(), target = renderer.getRenderTarget(), held = new Set<WebGLSync>();
      renderer.compile = (...args) => {
        const materials = oComp(...args);
        for (const mat of materials) if (!releases.has(mat)) {
          releases.set(mat, 0);
          mat.addEventListener('dispose', () => releases.set(mat, releases.get(mat)! + 1));
        }
        return materials;
      };
      renderer.extensions.has = name => name !== 'KHR_parallel_shader_compile' && has(name);
      gl.fenceSync = (...args) => { const sync = fence(...args)!; held.add(sync); return sync; };
      gl.clientWaitSync = sync => held.has(sync) ? gl.TIMEOUT_EXPIRED : gl.WAIT_FAILED;
      const early = warm();
      gl.fenceSync = fence; renderer.shadowMap.type = THREE.PCFShadowMap;
      const late = Promise.allSettled(warm());
      if (!pending) {
        ok((await late).every(r => r.status === 'rejected' && String(r.reason).includes('fence failed')), 'active failures');
        gl.clientWaitSync = wait; await Promise.all(early); await Promise.all(warm());
      }
      renderer.render = () => { throw new Error('stale warm draw'); };
      p.ctrl.dispose(); weather.dispose();
      const check = (count: number) => eq([...releases.values()].join(), [count, count, count].join(), 'distance, precipitation and splash releases');
      check(pending ? 0 : 1);
      if (pending) {
        ok((await late).every(r => r.status === 'fulfilled'), 'cancelled links'); check(0);
        gl.clientWaitSync = wait; await Promise.all(early); check(1);
      }
      eq(renderer.getRenderTarget(), target, 'warm target'); eq(gl.getError(), 0, 'warm GL');
      renderer.extensions.has = has; renderer.compile = oComp; renderer.render = oRen;
      renderer.shadowMap.type = THREE.BasicShadowMap; p.pl.dispose(); p.geo.dispose(); p.mat.dispose();
    }
    // 3. Post prewarm identity (A->B, C->D pending, dedup, late hooks, reject retry, simulated loss, real restore & hot GL=0).
    const pg = new AshfoxPostGraph(renderer, 'high'), pgSc = new THREE.Scene().add(new THREE.Mesh(new THREE.PlaneGeometry(4, 4), new THREE.MeshBasicMaterial({ color: 0x444444 })));
    const mkProd = (fn: () => Promise<void>) => ({ ids: ['sunVisibility'], giUniforms: { uAshfoxGiReady: { value: 0 }, uAshfoxGiPacked: { value: null } }, isDisposed: () => false, setTier() {}, updateAtmosphere() {}, syncGi() {}, syncSun() {}, trackWaterMaterials() {}, dispose() {}, sunVisibility: { prewarm: fn, uniforms: { uAshfoxSunVisReady: { value: 0 }, uAshfoxSunVisDir: { value: new THREE.Vector4() }, uAshfoxShaftParams: { value: new THREE.Vector4() } } } });
    const hits: string[] = []; let resC: (() => void) | undefined, resD: (() => void) | undefined, failOnce = true;
    const [pA, pB, pC, pD, pE] = [mkProd(async () => { hits.push('A'); }), mkProd(async () => { hits.push('B'); }), mkProd(() => new Promise<void>((res) => { hits.push('C'); resC = res; })), mkProd(() => new Promise<void>((res) => { hits.push('D'); resD = res; })), mkProd(async () => { hits.push('E'); if (failOnce) { failOnce = false; throw new Error('boom-E'); } })];
    await pg.prewarm(pgSc, cam, { producers: pA as never }); await pg.prewarm(pgSc, cam, { producers: pA as never });
    await pg.prewarm(pgSc, cam, { producers: pB as never }); await pg.prewarm(pgSc, cam, { producers: pB as never });
    const staleProducer = pg.prewarm(pgSc, cam, { producers: mkProd(async () => { throw new Error('retired producer'); }) as never });
    renderer.getContext = () => other;
    await staleProducer;
    renderer.getContext = getContext;
    const prC = pg.prewarm(pgSc, cam, { producers: pC as never }), prD = pg.prewarm(pgSc, cam, { producers: pD as never }); resC?.(); await prC; resD?.(); await prD;
    const lateW = new THREE.Group(); lateW.name = 'ashfoxWorldWeather'; lateW.userData.__ashfoxWeatherPrewarm = async () => { hits.push('W'); };
    pgSc.add(lateW); pgSc.userData.__ashfoxPointShadowPrewarm = async () => { hits.push('P'); };
    await pg.prewarm(pgSc, cam, { producers: pD as never }); await pg.prewarm(pgSc, cam, { producers: pD as never });
    let eErr = ''; try { await pg.prewarm(pgSc, cam, { producers: pE as never }); } catch (e) { eErr = (e as Error).message; }
    await pg.prewarm(pgSc, cam, { producers: pE as never });
    const oLost = gl.isContextLost.bind(gl); gl.isContextLost = () => true; await pg.prewarm(pgSc, cam, { producers: pE as never }); gl.isContextLost = oLost;
    await pg.prewarm(pgSc, cam, { producers: pE as never });
    let warmComp = 0, hotGets = 0, hotEn = 0, hotChk = 0; renderer.compile = (...args) => { warmComp++; return oComp(...args); };
    gl.getParameter = ((p: number) => (hotGets += 1, oGet(p))) as never; gl.isEnabled = ((c: number) => (hotEn += 1, oEn(c))) as never; gl.checkFramebufferStatus = ((t: number) => (hotChk += 1, oChk(t))) as never;
    pg.render(pgSc, cam, { producers: pE as never, cameraCut: true }); await pg.prewarm(pgSc, cam, { producers: pE as never });
    gl.getParameter = oGet; gl.isEnabled = oEn; gl.checkFramebufferStatus = oChk; pg.dispose();
    renderer.compile = oComp;
    for (const mode of ['cancel', 'success', 'overlap', 'first', 'second', 'throw'] as const) {
      const graph = new AshfoxPostGraph(renderer, 'high'), textures = renderer.info.memory.textures;
      const releases = new Map<THREE.Material, number>();
      let calls = 0;
      renderer.compile = (...args) => {
        const fail = mode === (++calls === 1 ? 'first' : 'second');
        if (mode === 'throw' && calls === 2) throw new Error('invalid_pass');
        args[0].traverse(mesh => {
          if (mesh instanceof THREE.Mesh) for (const mat of [mesh.material].flat()) {
            if (releases.has(mat)) continue;
            releases.set(mat, 0);
            mat.addEventListener('dispose', () => releases.set(mat, releases.get(mat)! + 1));
            if (fail) mat.onBeforeCompile = shader => { shader.fragmentShader += '\\n#error invalid_pass'; };
          }
        });
        return oComp(...args);
      };
      const warm = () => graph.prewarm(new THREE.Scene(), cam);
      const first = warm(), last = mode === 'overlap' ? warm() : first;
      if (mode === 'cancel' || mode === 'overlap') graph.dispose();
      if (mode === 'first' || mode === 'second' || mode === 'throw') ok(String(await first.catch(e => e)).includes('invalid_pass'), mode + ' link error');
      else await Promise.all([first, last]);
      graph.dispose();
      eq(renderer.info.memory.textures, textures, mode + ' releases targets');
      for (let i = 0; i < 60 && [...releases.values()].includes(0); i++) await new Promise(requestAnimationFrame);
      ok(releases.size && [...releases.values()].every(n => n === 1), mode + ' released once');
      eq(gl.getError(), 0, mode + ' GL');
    }
    renderer.compile = oComp;
    const r2 = new THREE.WebGLRenderer({ antialias: false }); r2.setSize(16, 16);
    const ext = r2.getContext().getExtension('WEBGL_lose_context'), pg2 = new AshfoxPostGraph(r2, 'high'), pgSc2 = new THREE.Scene();
    let realHits = 0; const pRe = mkProd(async () => { realHits += 1; }); await pg2.prewarm(pgSc2, cam, { producers: pRe as never });
    let realOk = realHits === 1;
    if (ext) {
      const lostP = new Promise<void>((res) => r2.domElement.addEventListener('webglcontextlost', (e) => { e.preventDefault(); res(); }, { once: true }));
      const restP = new Promise<void>((res) => r2.domElement.addEventListener('webglcontextrestored', () => res(), { once: true }));
      ext.loseContext(); await lostP; setTimeout(() => ext.restoreContext(), 10); await restP;
      await pg2.prewarm(pgSc2, cam, { producers: pRe as never }); realOk = realHits === 2;
    }
    pg2.dispose(); r2.dispose(); renderer.shadowMap.enabled = prevSm[0]; renderer.shadowMap.type = prevSm[1]; oSetRt(null);
    return [f0AfterWarm === f0Before && f0AfterNorm < f0Before && pThrew, [deadBinds, deadAllocs, deadDraws, deadHas], [wWarmChanged, wNormChanged > 0 && wMaskOk && wThrowOk], hits.join(''), eErr, [warmComp, hotGets, hotEn, hotChk], realOk];
  })();
  const glErr = gl.getError();
  graph.dispose(); renderer.dispose();
  const dsState = [
    dsDepthAfter, dsThrew,
    dsDepthAfterThrow, dsAutoClearAfterThrow,
    dsBindCalls, dsUnbindCalls,
  ];
  return { skyPixels, glErr, darkEv, brightEv, uiPx: [...uiPx], savedProj, projAfter, projCheck, s1, s2, s3, draws, seq, dsPx: [...dsPx], dsOutPx: [...dsOutPx], dsDraws, dsOkState, dsThrowState, dsAutoClearAfter, dsState, dsReusePx: [...dsReusePx], once, shaftCompositeCalls, svNoTaa: [...svNoTaa], svTaa: [...svTaa], mob, darkCheck, vigCheck, cont, cThrow, cReuse, giRes, giCapRes, giMaskRes, vgRes, rsRes: { rsErr, rsRet, rsInner: [...rsInner.slice(0, 6), rsInner[6] === null], rsOut: [rsOut[0] === vgCube, ...rsOut.slice(1)] }, gbRes, velRes, aeLive, aeMan, wgRough, aoRes, hbRes, basinRes, filmRes, wetFloors, v1Samplers, a1Probe, pwRes };
}
`;

const runSkyWebgl = async (): Promise<void> => {
  const r = await browser.runBrowserModule<{
    skyPixels: Record<string, number[]>;
    glErr: number;
    darkEv: number;
    brightEv: number;
    uiPx: number[];
    savedProj: number[];
    projAfter: number[];
    projCheck: {
      coldMsgs: string[];
      warmMsgs: string[];
      cam2Msg: string;
      resetDelta: number;
      restoreOk: boolean;
      fovOk: boolean;
    };
    s1: { jitterFrames: number; taaActive: boolean };
    s2: { jitterIndex: number; historyResets: number };
    s3: { historyResets: number };
    draws: [string, number, ...number[]][];
    seq: [number, number][];
    dsPx: number[];
    dsOutPx: number[];
    dsDraws: number[];
    dsOkState: boolean[];
    dsThrowState: boolean[];
    dsAutoClearAfter: boolean;
    dsState: [number, boolean, number, boolean, number, number];
    dsReusePx: number[];
    once: { off: number; sky: number[]; repeat: number; pomDraws: number };
    shaftCompositeCalls: number;
    svNoTaa: number[];
    svTaa: number[];
    mob: [
      number[],
      number[],
      number[],
      number[],
      boolean[][],
      boolean[],
      (boolean | number)[],
      (string | number | boolean)[],
    ];
    darkCheck: number[][];
    vigCheck: Record<
      'mFreshOpq' | 'mFreshTr' | 'mHiBefore' | 'mSwTr' | 'mSwOpq' | 'mHiAfter',
      number[][]
    >;
    cont: [number[], number[], number[], number[], boolean[]][];
    cThrow: boolean[];
    cReuse: number[][];
    giRes: {
      retiredPrograms: number;
      giNoProdReady: number;
      giPendingBefore: boolean;
      giProps: [number, number];
      giKeys: [number, number][];
      giUploaded: string[];
      giBound: [number, boolean];
      giCaught: string;
      giStaleIgnored: boolean;
      giUnloadCount: number;
      giMobileReady: number;
      giLate: [number, string | undefined];
    };
    giCapRes: {
      cNoRetry: boolean;
      cRec1: [number, number, number[]];
      cRec2: [number, number, number[], boolean];
      rFull: [number, number, boolean];
      rAfter: [number, number, boolean, boolean];
    };
    giMaskRes: [boolean[], number[][], (number | number[])[], (number | number[])[], number[]];
    vgRes: [boolean[], string, number, boolean, number[], number[]][];
    rsRes: { rsErr: string; rsRet: number; rsInner: unknown[]; rsOut: unknown[] };
    gbRes: unknown[][];
    velRes: { frames: number[][][]; ok: (boolean | number)[] }[];
    aeLive: [number, number, number, number[][], number[][]][];
    aeMan: [string, number, number][];
    wgRough: number[];
    aoRes: number[];
    hbRes: number[][];
    basinRes: {
      wet: number[][];
      dry: number[][];
      sh: number[][];
      off: number[][];
      vert: number[][];
      arr: number[][];
      wat: number[];
      ord: number[];
      borrowedDisp: number;
      ownedReleased: number;
    };
    filmRes: Record<'def' | 'auth' | 'rst' | 'isoA' | 'isoB' | 'isoA2', number[][]>;
    wetFloors: [number, number][];
    v1Samplers: {
      max: number;
      composite: number;
      ssr: number;
      slTrace: number;
    };
    a1Probe: {
      highlights: number[][];
      ramp: number[];
      bl: number[];
      lit: number[];
      bloomSamplers: number;
    };
    pwRes: unknown[];
  }>(BROWSER_SKY, {
    worldMeta: noonWorld,
    weatherTint: NIGHT.weatherTint,
  });
  assert.equal(r.glErr, 0, 'zero WebGL2 errors during direct sky + post camera optics');
  for (const [mode, px] of Object.entries(r.skyPixels)) {
    assert.equal(px[3], 255, `sky mode ${mode} opaque`);
    assert.ok(px[0]! + px[1]! + px[2]! > 30, `sky mode ${mode} non-black`);
  }
  assert.ok(
    r.darkEv > 0 && r.darkEv <= 0.65 && r.brightEv < 0 && r.brightEv < r.darkEv,
    `UI excluded & bounded anchored adaptation: dark=${r.darkEv} bright=${r.brightEv}`,
  );
  assert.ok(r.uiPx[0]! > 240 && r.uiPx[1]! > 240 && r.uiPx[2]! > 240, `nested ui ${r.uiPx}`);
  assert.deepEqual(r.projAfter, r.savedProj, 'camera projection restored unjittered');
  const expProj = 'Invalid post frame input: Projection matrix must contain 16 finite floats';
  assert.deepEqual(r.projCheck, {
    coldMsgs: [expProj, expProj],
    warmMsgs: [expProj, expProj],
    cam2Msg: expProj,
    resetDelta: 0,
    restoreOk: true,
    fovOk: true,
  });
  assert.ok(r.s1.taaActive && r.s1.jitterFrames === 16 && r.s2.jitterIndex === 3);
  assert.ok(r.s3.historyResets > r.s2.historyResets, 'world change resets history');
  const ssrDraws = r.draws.filter((d) => d[0] === 'ssr');
  assert.deepEqual(
    ssrDraws.map((d) => d[1]),
    [1, 0, 1, 0, 1, 0],
    'SSR cut/default/invalid/wet-to-dry/reuse',
  );
  for (const d of ssrDraws.slice(1)) {
    assert.deepEqual(d.slice(2), [0, 0, 0, 0, 0, 0], 'no reflected sky without a light source');
  }
  assert.deepEqual(
    r.draws.filter((d) => d[0] === 'taa').map((d) => d[1]),
    [1, 0, 1, 1, 0, 1, 1, 1, 1],
  );
  assert.ok(r.seq[8]![1] === r.seq[7]![1] && r.seq[8]![0] !== r.seq[7]![0], 'TAA runs w/ SSR off');
  assert.deepEqual(
    { px: r.dsPx, out: r.dsOutPx, draws: r.dsDraws, ok: r.dsOkState, thr: r.dsThrowState },
    {
      px: [0, 255, 0, 255],
      out: [255, 0, 0, 255],
      draws: [0, 1, 1],
      ok: Array<boolean>(6).fill(true),
      thr: Array<boolean>(6).fill(true),
    },
    'depthSurface nested continuation + background suppression',
  );
  assert.equal(r.dsAutoClearAfter, true, 'depthSurface continuation restores autoClear');
  assert.deepEqual(r.dsState, [0, true, 0, true, 2, 2], 'depthSurface unbinds on exit and throw');
  assert.ok(r.dsReusePx[0] === 0 && r.dsReusePx[2]! > 100 && r.dsReusePx[3]! < 200);
  assert.ok(r.once.off <= 1, `blended once over sky, wall and under water: off by ${r.once.off}`);
  assert.deepEqual(r.once.sky, [1, 1, 1], 'the sky is drawn once with and without water');
  assert.ok(r.once.repeat === 0 && r.once.pomDraws === 2, 'split near parallax frames repeat');
  assert.ok(
    r.shaftCompositeCalls === 0 && r.svNoTaa[1]! > 200 && r.svTaa[1]! > 200,
    `direct half-res shaft sampling: calls=${r.shaftCompositeCalls} noTaa=${r.svNoTaa} taa=${r.svTaa}`,
  );
  const [mUiPx, mScenePx, mHiddenPx, mSceneNoUiPx, mCalls, mOk, mFail, mSt] = r.mob;
  const ok = Array<boolean>(8).fill(true);
  assert.ok(mUiPx[0]! > 240 && mUiPx[1]! > 240 && mUiPx[2]! > 240, `mobile ui ${mUiPx}`);
  assert.deepEqual(
    { calls: mCalls, hidden: mHiddenPx, scene: mScenePx, st: mSt },
    {
      calls: [
        [false, false, true, true],
        [true, false, true, true],
        [true, true, true, false],
      ],
      hidden: mSceneNoUiPx,
      scene: mSceneNoUiPx,
      st: ['mobile', 0, 0, 1, 2, 'manual', 0, false],
    },
  );
  assert.deepEqual([mOk, mFail], [ok, [true, 1, ...ok]], 'mobile success/fail state & visibility');
  const [mDark, mAgx0, mAgx1, mTrans, emH1, mSwDark, mSwEm, emH2] = r.darkCheck;
  const srgb = (c: number) =>
    Math.round((c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055) * 255);
  const expDark = [...[0.04, 0.18, 0.5].map(srgb), 255];
  const expTrans = [...[0.04, 0.18, 0.5].map((c) => Math.round((srgb(c) / 255) * 128)), 128];
  for (const [got, exp, tag] of [
    [mDark!, expDark, 'mobile fresh dark EV0'],
    [mSwDark!, expDark, 'mobile high->mobile dark EV0'],
    [mTrans!, expTrans, 'mobile transparent alpha=0.5'],
  ] as const) {
    assert.ok(
      got.every((v, i) => Math.abs(v - exp[i]!) <= 2),
      `${tag}: got=${got} exp=${exp}`,
    );
  }
  assert.ok(mAgx0![0]! < mAgx0![1]! && mAgx0![1]! < mAgx0![2]!, `AgX channels=${mAgx0}`);
  assert.ok(
    mAgx1!.slice(0, 3).every((v, i) => v > mAgx0![i]!),
    `AgX EV+1=${mAgx1} EV0=${mAgx0}`,
  );
  assert.ok(
    emH1![1]! > 200 && emH1![0]! < 5 && emH1![2]! < 5 && mSwEm![1]! < 5,
    `em=${emH1}/${mSwEm}`,
  );
  assert.deepEqual(emH2, emH1, 'emissive restored after high->mobile->high');
  const { mFreshOpq, mFreshTr, mHiBefore, mSwTr, mSwOpq, mHiAfter } = r.vigCheck;
  assert.deepEqual(
    [mSwTr, mSwOpq, mHiAfter],
    [mFreshTr, mFreshOpq, mHiBefore],
    `mobile/high vignette parity: ${JSON.stringify(r.vigCheck)}`,
  );
  assert.ok(
    mFreshOpq.every((p) => p[3] === 255) &&
      mFreshTr.every((p) => p[3]! > 0 && p[3]! < 255) &&
      mFreshOpq.slice(0, 4).every((c) => c[2] === mFreshOpq[4]![2]) &&
      mFreshTr.slice(0, 4).every((c) => c[2] === mFreshTr[4]![2]) &&
      mHiAfter.slice(0, 4).every((c) => c[2]! < mHiAfter[4]![2]!),
    `alpha, mobile zero-vignette & high-tier vignette: ${JSON.stringify(r.vigCheck)}`,
  );
  for (const [i, [ui, fg, ctrl, draws, st]] of r.cont.entries()) {
    assert.ok(ui[0]! > 240 && ui[1]! > 240 && ui[2]! > 240, `cont[${i}] ui=${ui}`);
    assert.deepEqual(
      [fg, draws, st],
      [ctrl, [0, 1, 1], Array<boolean>(8).fill(true)],
      `cont[${i}]`,
    );
  }
  assert.deepEqual(
    [r.cThrow, r.cReuse[1]],
    [Array<boolean>(9).fill(true), r.cont[2]![2]],
    'UI continuation throw restores state and reuses next frame',
  );
  assert.ok(r.cReuse[0]![0]! > 240, `reuse ui=${r.cReuse[0]}`);
  assert.deepEqual(
    r.giRes,
    {
      retiredPrograms: 0,
      giNoProdReady: 0,
      giPendingBefore: true,
      giProps: [1, 1],
      giKeys: [0, 1, 2, 3, 4, 5, 6, 7].map((i) => [i, i]),
      giUploaded: [0, 1, 2, 3, 4, 5, 6, 7].map((i) => `${i}:0:0`).concat('0:0:0'),
      giBound: [1, true],
      giCaught: 'bad gi',
      giStaleIgnored: true,
      giUnloadCount: 7,
      giMobileReady: 0,
      giLate: [2, '0:0:0'],
    },
    'whenGiSettled barrier drains balanced bricks deterministically and handles lifecycle',
  );
  assert.deepEqual(
    r.giCapRes,
    {
      cNoRetry: true,
      cRec1: [8, 8, [1, 2, 3, 4, 5, 6, 7, 8]],
      cRec2: [8, 8, [2, 3, 4, 5, 6, 7, 8, 10], false],
      rFull: [64, 64, false],
      rAfter: [64, 64, true, false],
    },
    'resident GI bricks recover deterministically after atlas frees capacity',
  );
  const [gmDec, [cP, nP, cS, nS, lD, lT], gmM, gmR, gmAlloc] = r.giMaskRes;
  const near = (a: number[], b: number[]) => a.every((v, i) => Math.abs(v - b[i]!) <= 2e-3);
  const pass = 1 - 0.25 * (1 - 0.5);
  const baked = [0.5, 0.25, 0.125].map((v) => v * LPV_COS_C0);
  const zeroRgb = (p: number[]) => p[0] === 0 && p[1] === 0 && p[2] === 0;
  const zeroA = (p: number[]) => zeroRgb(p) && Math.abs(p[3]! - pass) <= 2e-3;
  assert.deepEqual(
    [gmDec, gmAlloc, gmM[7]],
    [[true, false], [0, 0, 0], lD],
    'giMask dec/alloc/lit',
  );
  assert.ok(
    near(cP!, [...baked, pass]) &&
      near(cS!, baked) &&
      zeroRgb(nS!) &&
      nP![0]! > nP![1]! &&
      nP![1]! > nP![2]! &&
      nP![2]! > 0 &&
      Math.abs(nP![3]! - pass) <= 2e-3 &&
      lT![0]! > lD![0]!,
  );
  assert.ok(
    near(gmM[2] as number[], cP!) && zeroA(gmM[3] as number[]) && zeroA(gmM[4] as number[]),
  );
  assert.ok(zeroRgb(gmM[5] as number[]) && zeroRgb(gmM[6] as number[]));
  assert.ok(
    gmR[0] === gmM[1] &&
      gmR[1] === gmM[0] &&
      near(gmR[2] as number[], cP!) &&
      zeroA(gmR[3] as number[]),
  );
  assert.deepEqual(
    r.vgRes,
    [
      [[true, true, true, true], 'seed fail', 1, false, [0, 255, 0, 255], [255, 0, 0, 255]],
      [[true, true, true, true], 'ch fail', 1, false, [0, 255, 0, 255], [255, 0, 0, 255]],
      [[true, true, true, true], '', 1, true, [0, 255, 0, 255], [255, 0, 0, 255]],
      [[true, true, true, true], '', 1, false, [0, 255, 0, 255], []],
    ],
    'voxelGi propagate restores target, face, mip, autoClear across ok/seed/ch/default',
  );
  assert.deepEqual(
    [r.rsRes, r.gbRes],
    [
      {
        rsErr: 'rs',
        rsRet: 0,
        rsInner: [null, 0, 0, true, 4, 2, true],
        rsOut: [true, 3, 1, false, 0, 0, true, true],
      },
      [
        [true, 3, 1, false, 0, 0, true, true, '', [0, 255, 0, 255], [255, 0, 0, 255]],
        [true, 3, 1, false, 0, 0, true, true, 'gb fail', [0, 255, 0, 255], [255, 0, 0, 255]],
      ],
    ],
    'withRenderState nested/zero/null/throw & PostGbufferPass face/mip/shared-material restore',
  );
  const [vS, vE] = r.velRes;
  const zero = [0, 0, 0, 255];
  assert.deepEqual(vS!.frames, vE!.frames, `shared vs separate: ${JSON.stringify(r.velRes)}`);
  assert.deepEqual(
    [vS!.ok, vE!.frames[0], vE!.frames[3], vE!.frames[4], vE!.frames[5]],
    [[true, true, 0, 0, 15, 15], [zero, zero], [zero, zero], vE!.frames[1], [zero, zero]],
  );
  assert.ok(vE!.frames[1]![0]![0]! > 0 && vE!.frames[1]![1]![0] === 0, `move A: ${vE!.frames[1]}`);
  assert.ok(vE!.frames[2]![0]![0] === 0 && vE!.frames[2]![1]![0]! > 0, `rev B: ${vE!.frames[2]}`);
  for (const [ev, lo, hi, got, ctrl] of r.aeLive) {
    const a = Math.min(hi, Math.max(lo, ev));
    assert.deepEqual(got, ctrl, `aeLive[${ev},${lo},${hi}] mismatch vs bounded ${a}`);
    const okEv = (v: number) => Number.isFinite(v) && v >= lo - 1e-3 && v <= hi + 1e-3;
    for (const [ad, tg, mul, pm] of got)
      assert.ok(
        okEv(ad!) &&
          okEv(tg!) &&
          Number.isFinite(mul) &&
          Number.isFinite(pm) &&
          Math.abs(mul! - 2 ** ad!) <= Math.max(0.02, 2 ** ad! * 0.01),
        `aeLive ${[ad, tg, mul, pm]}`,
      );
    assert.ok(got[3]![0] === got[3]![1] && got[3]![2] === got[3]![3], `aeLive cut=${got[3]}`);
    if (ev === 0)
      assert.ok(got[2]![1]! < got[1]![1]! && got[2]![0]! < got[1]![0]!, `aeLive dir=${got}`);
  }
  assert.ok(
    r.aeMan[0]![0] === 'manual' &&
      r.aeMan[0]![1] === 0 &&
      r.aeMan[1]![1] === 1 &&
      r.aeMan[1]![2]! > r.aeMan[0]![2]! &&
      r.aeMan[2]![2] === r.aeMan[0]![2],
    `aeMan=${r.aeMan}`,
  );
  // W2-A semantic checks: wet shelter/foliage separation, contact AO no-halo, HDR bloom, GI bound.
  assert.ok(
    r.wgRough[0]! > 200 && r.wgRough[3]! >= 220 && r.wgRough[1]! <= r.wgRough[2]!,
    `wgRough=${r.wgRough}`,
  );
  assert.ok(
    r.aoRes[0]! < r.aoRes[1]! && r.aoRes[2]! >= 235,
    `aoRes postBase/open/farWall=${r.aoRes}`,
  );
  assert.ok(
    r.hbRes[0]![0]! > 20 &&
      r.hbRes[1]![0]! > 20 &&
      r.hbRes[1]![1]! > 0 &&
      Math.abs(r.hbRes[0]![1]! - r.hbRes[1]![1]!) < 60,
    `hbRes=${JSON.stringify(r.hbRes)}`,
  );
  // The first pair has equal mean flux. Only the small emitter exceeds the knee.
  const [, , spot, dim, hot, moved, wide, field, full] = r.hbRes;
  assert.ok(dim![0] === 0 && spot![3]! > 0 && Math.abs(field![0]! - 137) <= 2);
  assert.ok(spot![5]! < hot![5]! && spot![5]! < wide![5]!);
  assert.ok(spot![3]! < hot![3]! && spot![3]! < wide![3]!);
  assert.ok(full!.slice(0, 5).every((v) => v === 255) && full![5]! > wide![5]!);
  for (const row of [hot!, moved!]) {
    const [core, , near, mid, far, saturated, detail] = row;
    assert.ok(core === 255 && near! > mid! && mid! > far! && far! > 0, JSON.stringify(row));
    assert.ok(detail! > 12 && Math.abs(saturated! / hot![5]! - 1) < 0.4, JSON.stringify(row));
  }
  // #3202: packed terrain basin potential pools only in basin across 2D and DataArrayTexture paths.
  const br = r.basinRes;
  for (const [tag, px] of [
    ['2d', br.wet],
    ['arr', br.arr],
  ] as const) {
    assert.ok(
      px[0]![1]! > 150 && px[0]![0]! < 90 && px[1]![1] === 0 && px[1]![0]! >= px[0]![0]! + 50,
      `basin ${tag}=${JSON.stringify(px)}`,
    );
  }
  for (const [tag, px] of [
    ['dry', br.dry],
    ['sheltered', br.sh],
    ['wetOff', br.off],
  ] as const) {
    assert.ok(px[0]![1] === 0 && px[0]![0]! > 200, `control ${tag}=${JSON.stringify(px)}`);
  }
  assert.ok(
    br.vert[0]![1] === 0 &&
      br.vert[0]![0]! > br.wet[0]![0]! + 100 &&
      br.vert[0]![0]! < br.dry[0]![0]!,
    `control vertical=${JSON.stringify(br.vert)} wet=${JSON.stringify(br.wet)} dry=${JSON.stringify(br.dry)}`,
  );
  assert.ok(
    br.wat[0]! <= 16 && br.wat[1] === 0 && br.wat[2] === 255 && br.wat[3] === 0,
    `wat=${br.wat}`,
  );
  assert.ok(
    br.ord[1] === 0 && br.borrowedDisp === 0 && br.ownedReleased >= 1,
    `ord/disp=${JSON.stringify(br)}`,
  );
  const b = createVoxelGiBrick(0, 0, 0, 1, true);
  const wall = voxelGiCellIndex(5, 4, 4);
  const src = voxelGiCellIndex(4, 4, 4);
  b.opacity[wall] = 1;
  b.albedo[wall * 3] = 0.9;
  b.albedo[wall * 3 + 1] = 0.1;
  b.albedo[wall * 3 + 2] = 0.1;
  b.shR[src * 4] = b.shG[src * 4] = b.shB[src * 4] = 2;
  const sum = (a: Float32Array) => a.reduce((s, v, i) => (i % 4 === 0 ? s + v : s), 0);
  const e0 = sum(b.shR);
  propagateLpvStep(b, b.shR, b.shG, b.shB, b.tmpR, b.tmpG, b.tmpB);
  const e1 = sum(b.tmpR);
  assert.ok(e1 < e0 && b.tmpR[src * 4]! > b.tmpB[src * 4]!, `gi bound/color e0=${e0} e1=${e1}`);
  assert.equal(b.tmpR[voxelGiCellIndex(6, 4, 4) * 4], 0, 'opaque wall blocks GI leak');
  // Canonical AgX + optional display-linear film grade (neutral defaults 1, 0, 0) and reset.
  const { def, auth, rst, isoA, isoB, isoA2 } = r.filmRes;
  const [w0, w12, w35] = r.wetFloors;
  assert.deepEqual(def[0]!.slice(0, 3), [0, 0, 0], 'zero black floor preserved');
  const gNear = (a: number[], b: number[]) =>
    a.slice(0, 3).every((v, i) => Math.abs(v - b[i]!) <= 2);
  for (const [k, ok] of Object.entries({
    gradeParity:
      `${def}` === `${rst}` &&
      `${isoA}` === `${isoA2}` &&
      `${isoA}` !== `${isoB}` &&
      gNear(auth[1]!, [55, 46, 42]) &&
      gNear(auth[2]!, [159, 138, 116]) &&
      gNear(auth[3]!, [235, 226, 208]),
    mid: def[2]![0]! > def[1]![0]! && def[3]![0]! > def[2]![0]!,
    wf:
      [0, 0.12, 0.35].every(
        (f, i) => Math.abs([w0, w12, w35][i]![0]! - Math.round(f * 255)) <= 1,
      ) && w12![1]! > w12![0]!,
  }))
    assert.ok(ok, `${k}: ${JSON.stringify(k === 'wf' ? r.wetFloors : r.filmRes)}`);
  const v1s = r.v1Samplers;
  assert.ok(
    v1s.composite > 0 && v1s.composite <= 16 && v1s.ssr <= 16 && v1s.slTrace <= 16,
    `v1Samplers=${JSON.stringify(v1s)}`,
  );
  // #3491: single AgX 2.2 curve (no 16% midtone lift / 0.76 shoulder), exposed-white bloom knee, single AO.
  const a1 = r.a1Probe;
  const [sky, cloud, flame] = a1.highlights;
  assert.ok(
    sky![0]! < sky![1]! &&
      sky![1]! < sky![2]! &&
      sky![0]! < cloud![0]! &&
      flame![0]! > flame![1]! &&
      flame![1]! > flame![2]!,
    JSON.stringify(a1.highlights),
  );
  assert.ok(
    Math.abs(a1.ramp[0]! - 128) <= 3 &&
      Math.abs(a1.ramp[1]! - 202) <= 3 &&
      a1.ramp[2]! >= 250 &&
      a1.bl[0] === 0 &&
      a1.bl[1] === 0 &&
      a1.bl[2]! > 10 &&
      a1.lit[0]! > 0 &&
      a1.lit[0] === a1.lit[1] &&
      a1.lit[2] === 0 &&
      a1.lit[3]! > 0 &&
      a1.bloomSamplers <= 16,
    `a1Probe=${JSON.stringify(a1)}`,
  );
  // #3512: prewarm masks, retired cube ownership, producer/hook identity, loss/restore & budgets.
  assert.deepEqual(r.pwRes, [
    true,
    [0, 0, 0, false],
    [0, true],
    'ABCDWPEEEWP',
    'boom-E',
    [0, 0, 0, 0],
    true,
  ]);
  console.log('worldpostfx: quality specs + direct WebGL2 sky + auto-exposure/TAA verified');
};

registerTest(runSkyWebgl());
