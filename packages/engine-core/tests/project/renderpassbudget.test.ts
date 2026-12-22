import assert from 'node:assert/strict';
import path from 'node:path';
import { runBrowserModule, THREE_TEST_PRELUDE } from '../support/chromeHarness';
import { registerTest } from '../support/pending';

const B = `
import * as THREE from 'three';
import '../../../../packages/library/sdk/three/adapters/v185';
import { ContinuationDepthResolver, withDepthBlitState, withRenderPassState } from '../../../../packages/library/sdk/three/core/depthSurface/index';
import { SunVisibilityPass } from '../../../../packages/library/sdk/three/core/sunVisibility/index';
import { createPointShadowRenderer } from '../../../../packages/library/sdk/three/adapters/v185/pointShadowFace';
import { WorldCascades } from '../../../../packages/library/sdk/three/core/worldCascades';
import { createWorldWeatherController } from '../../../../packages/library/sdk/three/core/worldWeather';
import { WetnessController } from '../../../../packages/library/sdk/spec/wetness';
${THREE_TEST_PRELUDE}
export async function run() {
  const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
  renderer.setSize(32, 32); renderer.shadowMap.enabled = true; renderer.shadowMap.type = THREE.BasicShadowMap;
  failOnShaderError(renderer);
  const gl = renderer.getContext() as WebGL2RenderingContext;
  const mkRt = (w: number, h: number) => new THREE.WebGLRenderTarget(w, h, { depthBuffer: true, depthTexture: new THREE.DepthTexture(w, h, THREE.UnsignedIntType) });
  const [src, m0, m1, sc] = [mkRt(32, 32), mkRt(128, 128), mkRt(128, 128), mkRt(32, 32)];
  const ortho = new THREE.OrthographicCamera(-10, 10, 10, -10, 0.5, 50);
  const csm = { lights: [m0, m1].map((map) => ({ shadow: { map, camera: ortho, matrix: new THREE.Matrix4() } })), shadowMapSize: 128, breaks: [0.5, 1], maxFar: 100 };
  const [sv, dr, pt] = [new SunVisibilityPass('high'), new ContinuationDepthResolver(), createPointShadowRenderer()];
  const lamp = new THREE.PointLight(0xffffff, 1, 10); lamp.shadow.mapSize.set(32, 32);
  const [persp, scene, g] = [new THREE.PerspectiveCamera(45, 1, 0.25, 100), new THREE.Scene(), new THREE.Group()];
  sv.attachToGroup(g); scene.add(g);
  sv.updateFromAtmosphere(csm as never, 0b11, new THREE.Vector3(0, 1, 0), new THREE.Color(1, 1, 1), 1, { altitudeM: 100, coverage: 0, density: 0, storm: 0, clockS: 0, windScaleX: 1, windScaleZ: 1, cloudLayers: 1 }, renderer);
  const mesh = g.getObjectByName('ashfoxSunShaftsComposite') as THREE.Mesh;
  const step = () => { sv.syncCascadeDepth(renderer, csm as never, 0b11); dr.resolve(renderer, src, 32, 32); pt.copyStaticFace(renderer, lamp, 0); renderer.setRenderTarget(sc); mesh.onBeforeRender(renderer, scene, persp, mesh.geometry, mesh.material as THREE.Material, null as never); };
  pt.prepareCube(renderer, lamp); step();
  let gets = 0, en = 0, chk = 0;
  const [oGet, oEn, oChk] = [gl.getParameter.bind(gl), gl.isEnabled.bind(gl), gl.checkFramebufferStatus.bind(gl)];
  gl.getParameter = ((p: number) => (gets++, oGet(p))) as never; gl.isEnabled = ((c: number) => (en++, oEn(c))) as never; gl.checkFramebufferStatus = ((t: number) => (chk++, oChk(t))) as never;
  try { step(); } finally { gl.getParameter = oGet; gl.isEnabled = oEn; gl.checkFramebufferStatus = oChk; }
  sc.scissorTest = true; sc.scissor.set(2, 3, 4, 5); renderer.setRenderTarget(sc);
  const fA = (renderer.properties.get(src) as { __webglFramebuffer: WebGLFramebuffer }).__webglFramebuffer;
  const fB = (renderer.properties.get(sc) as { __webglFramebuffer: WebGLFramebuffer }).__webglFramebuffer;
  let threw = false;
  try { withDepthBlitState(renderer, gl, fA, fB, () => { withRenderPassState(renderer, () => { renderer.setRenderTarget(m0); throw new Error('abort'); }); }); } catch { threw = true; }
  const b = oGet(gl.SCISSOR_BOX) as Int32Array;
  const nestedOk = threw && oEn(gl.SCISSOR_TEST) && b[0] === 2 && b[1] === 3 && b[2] === 4 && b[3] === 5 && oGet(gl.READ_FRAMEBUFFER_BINDING) === fB && oGet(gl.DRAW_FRAMEBUFFER_BINDING) === fB && renderer.getRenderTarget() === sc;
  const casc = new WorldCascades(), cam = new THREE.PerspectiveCamera(45, 1, 0.25, 100);
  const pts = (z: number) => [-1, 1].flatMap((x) => [-1, 1].map((y) => new THREE.Vector3(x, y, z)));
  const mkL = () => { const l = new THREE.DirectionalLight(); Object.assign(l.shadow.camera, { left: -20, right: 20, top: 20, bottom: -20, near: 0.5, far: 200 }); return l; };
  const csmC = { camera: cam, lightDirection: new THREE.Vector3(0, -1, 0), lightMargin: 10, shadowMapSize: 512, lights: [mkL(), mkL(), mkL()], frustums: [0, 1, 2].map(() => ({ vertices: { near: pts(-1), far: pts(1) } })), updateFrustums() {} };
  const stepC = (x: number) => { cam.position.set(x, 0, 0); cam.updateMatrixWorld(); casc.update(csmC as never, cam); return casc.getDirtyMask(); };
  stepC(0);
  const [smallMask, step1Mask, step2Mask, teleMask] = [stepC(1.5), stepC(3), stepC(3), stepC(80)];
  const w = createWorldWeatherController(new THREE.Group(), { wetness: new WetnessController(), quality: 'high' });
  const [p1, p2] = [w.prewarm(renderer, cam), w.prewarm(renderer, cam)];
  const wOk = p1 === p2 && w.group.children.length === 0;
  await p1; w.dispose();
  const mipRt = new THREE.WebGLRenderTarget(16, 16, { generateMipmaps: true });
  renderer.setRenderTarget(mipRt, 0, 1);
  const scratch = oGet(gl.DRAW_FRAMEBUFFER_BINDING);
  withDepthBlitState(renderer, gl, fA, fB, () => {});
  const mipDirect = scratch !== fA && scratch !== fB && oGet(gl.READ_FRAMEBUFFER_BINDING) === scratch && oGet(gl.DRAW_FRAMEBUFFER_BINDING) === scratch;
  const mipNested = withRenderPassState(renderer, () => { withDepthBlitState(renderer, gl, fA, fB, () => {}); return oGet(gl.READ_FRAMEBUFFER_BINDING) === scratch && oGet(gl.DRAW_FRAMEBUFFER_BINDING) === scratch && withDepthBlitState(renderer, gl, fA, fB, () => oGet(gl.READ_FRAMEBUFFER_BINDING) === fA); });
  const dead = mkRt(16, 16); renderer.setRenderTarget(dead);
  const oComp = renderer.compileAsync.bind(renderer); let done!: () => void;
  renderer.compileAsync = () => new Promise<void>((res) => { done = res; });
  const wd = createWorldWeatherController(new THREE.Group(), { wetness: new WetnessController(), quality: 'high' });
  const pd = wd.prewarm(renderer, cam); dead.dispose(); renderer.setRenderTarget(null); done(); await pd;
  renderer.compileAsync = oComp; const deadOk = !renderer.properties.has(dead); wd.dispose();
  const glErr = gl.getError();
  const qMat = new THREE.MeshBasicMaterial({ color: 0x00ff00, depthTest: false, depthWrite: false });
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), qMat), qScene = new THREE.Scene();
  const qCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1); qScene.add(quad);
  const px = new Uint8Array(4), prevAuto = renderer.autoClear; renderer.autoClear = false;
  const gAt = (x: number, y: number) => { gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); return px[1]!; };
  let scissorOk = true;
  const v4 = new THREE.Vector4(), ctrl = new THREE.WebGLRenderer({ antialias: false }), cSc = mkRt(32, 32), cGl = ctrl.getContext() as WebGL2RenderingContext;
  const snap = (r: THREE.WebGLRenderer, gg: WebGL2RenderingContext) => [r.getRenderTarget() ? 1 : 0, ...Array.from(gg.getParameter(gg.VIEWPORT) as Int32Array), ...r.getViewport(v4).toArray(), ...r.getCurrentViewport(v4).toArray(), ...Array.from(gg.getParameter(gg.SCISSOR_BOX) as Int32Array), ...r.getScissor(v4).toArray(), gg.isEnabled(gg.SCISSOR_TEST) ? 1 : 0, r.getScissorTest() ? 1 : 0].join(',');
  for (const dpr of [1, 1.5, 2]) {
    const rBox = [1, 3, 5, 7].map((v) => Math.round(v * dpr)), fBox = [1, 3, 5, 7].map((v) => Math.floor(v * dpr));
    for (const onTarget of [false, true]) for (const afterBind of [false, true]) {
      const exp = onTarget ? (afterBind ? rBox : [1, 3, 5, 7]) : (afterBind ? rBox : fBox);
      const init = (r: THREE.WebGLRenderer, t: THREE.WebGLRenderTarget) => {
        r.setPixelRatio(dpr); r.setSize(32, 32);
        if (onTarget) { t.scissorTest = !afterBind; t.scissor.set(afterBind ? 0 : 1, afterBind ? 0 : 3, afterBind ? 32 : 5, afterBind ? 32 : 7); if (!afterBind) { r.setViewport(7, 8, 15, 17); r.setScissor(3, 4, 9, 11); r.setScissorTest(false); } r.setRenderTarget(t); }
        else if (!afterBind) { r.setViewport(1, 2, 30, 40); r.setScissor(1, 3, 5, 7); r.setScissorTest(true); r.setRenderTarget(null); }
        if (afterBind) { if (!onTarget) r.setRenderTarget(null); r.setViewport(1, 2, 30, 40); r.setScissor(1, 3, 5, 7); r.setScissorTest(true); }
      };
      for (const boom of [false, true]) {
        init(renderer, sc); init(ctrl, cSc);
        const want = snap(ctrl, cGl);
        try { withRenderPassState(renderer, () => withRenderPassState(renderer, () => { renderer.setRenderTarget(onTarget ? null : m0); renderer.setViewport(4, 5, 6, 7); renderer.setScissor(0, 0, 2, 2); renderer.setScissorTest(false); if (boom) throw new Error('t'); })); } catch {}
        const s0 = snap(renderer, gl), s1 = (withRenderPassState(renderer, () => {}), snap(renderer, gl));
        const sb = oGet(gl.SCISSOR_BOX) as Int32Array;
        withRenderPassState(renderer, () => { renderer.setScissorTest(false); gl.clearColor(0, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT); });
        renderer.render(qScene, qCam);
        const pxOk = oEn(gl.SCISSOR_TEST) && exp.every((v, i) => sb[i] === v) && renderer.getRenderTarget() === (onTarget ? sc : null)
          && gAt(exp[0]!, exp[1]!) > 200 && gAt(exp[0]! - 1, exp[1]!) === 0 && gAt(exp[0]! + exp[2]! - 1, exp[1]! + exp[3]! - 1) > 200 && gAt(exp[0]! + exp[2]!, exp[1]!) === 0;
        renderer.setRenderTarget(null); ctrl.setRenderTarget(null);
        scissorOk = scissorOk && s0 === want && s1 === want && snap(renderer, gl) === snap(ctrl, cGl) && pxOk;
      }
    }
  }
  cSc.depthTexture?.dispose(); cSc.dispose(); ctrl.dispose();
  const dst = mkRt(32, 32), fDst = (renderer.setRenderTarget(dst), (renderer.properties.get(dst) as { __webglFramebuffer: WebGLFramebuffer }).__webglFramebuffer);
  gl.clearBufferfv(gl.DEPTH, 0, [0.9]); gl.clearColor(0, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT);
  renderer.setRenderTarget(src); gl.clearBufferfv(gl.DEPTH, 0, [0.25]);
  renderer.setRenderTarget(sc); gl.clearBufferfv(gl.DEPTH, 0, [0.75]); renderer.setScissorTest(false);
  renderer.state.bindFramebuffer(gl.READ_FRAMEBUFFER, fA); renderer.state.bindFramebuffer(gl.FRAMEBUFFER, fB); renderer.state.bindFramebuffer(gl.READ_FRAMEBUFFER, fA);
  const rdOk = oGet(gl.READ_FRAMEBUFFER_BINDING) === fA && oGet(gl.DRAW_FRAMEBUFFER_BINDING) === fB;
  let rdAbort = false;
  try { withDepthBlitState(renderer, gl, fA, fDst, () => { gl.blitFramebuffer(0, 0, 32, 32, 0, 0, 32, 32, gl.DEPTH_BUFFER_BIT, gl.NEAREST); throw new Error('a'); }); } catch { rdAbort = true; }
  const rdRestore = rdAbort && oGet(gl.READ_FRAMEBUFFER_BINDING) === fA && oGet(gl.DRAW_FRAMEBUFFER_BINDING) === fB;
  renderer.setRenderTarget(dst); qMat.depthTest = true; quad.position.z = -0.5; renderer.render(qScene, qCam);
  const depthOk = gAt(16, 16) === 0;
  renderer.setScissor(1, 3, 5, 7); renderer.setScissorTest(true); renderer.resetState();
  withRenderPassState(renderer, () => { renderer.setScissor(2, 2, 4, 4); renderer.setScissorTest(true); });
  const resetOk = !oEn(gl.SCISSOR_TEST);
  renderer.autoClear = prevAuto; quad.geometry.dispose(); qMat.dispose(); dst.depthTexture?.dispose(); dst.dispose();
  sv.dispose(); dr.dispose(); pt.dispose(); lamp.dispose(); mipRt.dispose();
  for (const rt of [src, m0, m1, sc]) { rt.depthTexture?.dispose(); rt.dispose(); }
  renderer.dispose();
  return [gets, en, chk, nestedOk, mipDirect && mipNested, deadOk, scissorOk, rdOk && rdRestore && depthOk && resetOk, smallMask, step1Mask, step2Mask, teleMask, wOk, glErr];
}`;

registerTest(
  (async () => {
    const r = await runBrowserModule<(number | boolean)[]>(
      B,
      {},
      path.resolve(__dirname, '../support'),
    );
    const [gets, en, chk, nestedOk, mipOk, deadOk, scOk, rdOk, small, s1m, s2m, tele, wOk, glErr] =
      r;
    assert.deepEqual(
      [gets, en, chk, nestedOk, mipOk, deadOk, scOk, rdOk, small, tele, wOk, glErr],
      [0, 0, 0, true, true, true, true, true, 1, 0b111, true, 0],
    );
    const s1 = Number(s1m) & 0b110;
    assert.ok(s1 !== 0 && (s1 & (s1 - 1)) === 0 && (Number(s2m) & 0b110) !== 0 && s2m !== s1m);
  })(),
);
