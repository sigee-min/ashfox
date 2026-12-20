import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { POST_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/post';
import { runBrowserModule, THREE_TEST_PRELUDE } from '../support/chromeHarness';
import { registerTest } from '../support/pending';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const postGlsl = fs.readFileSync(
  path.join(REPO_ROOT, 'packages/library/sdk/three/adapters/v185/shaders/post.glsl'),
  'utf8',
);
const worldPomGlsl = fs.readFileSync(
  path.join(REPO_ROOT, 'packages/library/sdk/three/adapters/v185/shaders/worldPom.glsl'),
  'utf8',
);

// 1. Hard-cut invariants: no duplicate tone curve, toe lift, or per-mip bloom inflation.
assert.ok(!postGlsl.includes('toeLift'), 'toeLift black-floor washout must remain deleted');
assert.ok(!postGlsl.includes('shadowToe'), 'duplicate post-AgX curve must remain deleted');
assert.ok(
  !postGlsl.includes('clamp(uBlendWeight, 0.0, 1.0)) * 1.18'),
  'per-mip 1.18 bloom inflation must remain deleted',
);
assert.ok(
  worldPomGlsl.includes('ashfoxSpecularAaRoughness') && worldPomGlsl.includes('wetFilm'),
  'worldPom must provide subpixel specular AA and wet water-film GGX coupling',
);
for (const tier of ['ultra', 'high', 'balanced'] as const) {
  const s = POST_QUALITY_TIERS[tier];
  assert.ok(
    s.enabled && s.bloomThreshold > 0.3 && s.bloomThreshold < 0.6 && s.bloomIntensity > 0.5,
    `${tier} bloom spec out of range: ${JSON.stringify(s)}`,
  );
}
assert.equal(POST_QUALITY_TIERS.mobile.enabled, false);
assert.equal(POST_QUALITY_TIERS.mobile.bloomIntensity, 0);

// 2. Real Chrome WebGL2 probes for single film response, bloom separation, and wet specular AA.
const BROWSER_PROBE = `
import * as THREE from 'three';
${THREE_TEST_PRELUDE}
export async function run(p: { postGlsl: string; pomGlsl: string }) {
  const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
  renderer.setSize(4, 1);
  failOnShaderError(renderer);
  const gl = renderer.getContext();
  const sec = (src: string, name: string) =>
    src.split('// @section ' + name)[1]!.split('// @section ')[0]!;
  const core = sec(p.postGlsl, 'postCore');
  const vert = sec(p.postGlsl, 'quadVert');
  const compFrag = core + '\\n' + sec(p.postGlsl, 'compositeFrag');
  const bloomFrag = core + '\\n' + sec(p.postGlsl, 'bloomExtractFrag');
  const solid = (r: number, g: number, b: number, a = 1) => {
    const t = new THREE.DataTexture(new Float32Array([r, g, b, a]), 1, 1, THREE.RGBAFormat, THREE.FloatType);
    t.minFilter = t.magFilter = THREE.NearestFilter; t.needsUpdate = true; return t;
  };
  const quad = new THREE.Mesh(
    new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1,-1,0,3,-1,0,-1,3,0]), 3))
      .setAttribute('uv', new THREE.BufferAttribute(new Float32Array([0,0,2,0,0,2]), 2)),
  );
  const qScene = new THREE.Scene().add(quad);
  const qCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const rt = new THREE.WebGLRenderTarget(1, 1, { type: THREE.FloatType, format: THREE.RGBAFormat });
  const buf = new Float32Array(4);
  const evalComp = (rgb: [number, number, number], em: [number, number, number, number], bloom: [number, number, number], evMul: number, useAgx: number) => {
    const texs = [solid(rgb[0], rgb[1], rgb[2], 1), solid(0,0,1,5), solid(0.5,0,0,1), solid(em[0],em[1],em[2],em[3]), solid(1,5,0,1), solid(0,0,0,0), solid(bloom[0],bloom[1],bloom[2],1), solid(0,0,0,1)];
    const mat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3, vertexShader: vert, fragmentShader: compFrag, depthTest: false, depthWrite: false,
      uniforms: {
        uSceneColorTex: { value: texs[0] }, uDepthNormalTex: { value: texs[1] }, uMaterialTex: { value: texs[2] }, uEmissiveTex: { value: texs[3] },
        uGtaoTex: { value: texs[4] }, uSsrTex: { value: texs[5] }, uBloomTex: { value: texs[6] }, uHistoryTex: { value: texs[5] },
        uVelocityTex: { value: texs[5] }, uTaaTex: { value: texs[0] }, uExposureTex: { value: texs[7] }, uShaftTex: { value: texs[5] },
        uShaftHalfTexel: { value: new THREE.Vector2(1, 1) }, uShaftSigmaM: { value: 1 }, uShaftIntensity: { value: 0 }, uCameraFar: { value: 200 },
        uExposureMul: { value: evMul }, uBloomIntensity: { value: 0.82 }, uIndirectShare: { value: 0.9 }, uVignetteStrength: { value: 0 },
        uUseGtao: { value: 1 }, uUseSsr: { value: 0 }, uUseBloom: { value: 1 }, uUseAgx: { value: useAgx }, uUseTaa: { value: 0 },
        uUseAutoExposure: { value: 0 }, uUseShafts: { value: 0 }, uDebugView: { value: 0 },
      },
    });
    quad.material = mat; renderer.setRenderTarget(rt); renderer.render(qScene, qCam);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.FLOAT, buf);
    const out = [buf[0]!, buf[1]!, buf[2]!];
    mat.dispose(); texs.forEach((t) => t.dispose()); return out;
  };
  const evalBloom = (em: [number, number, number, number], sc: [number, number, number]) => {
    const tEm = solid(em[0], em[1], em[2], em[3]), tSc = solid(sc[0], sc[1], sc[2], 1);
    const mat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3, vertexShader: vert, fragmentShader: bloomFrag, depthTest: false, depthWrite: false,
      uniforms: { uEmissiveTex: { value: tEm }, uSceneColorTex: { value: tSc }, uThreshold: { value: 0.38 }, uKnee: { value: 0.38 }, uSceneThreshold: { value: 1.25 }, uSceneKnee: { value: 0.45 } },
    });
    quad.material = mat; renderer.setRenderTarget(rt); renderer.render(qScene, qCam);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.FLOAT, buf);
    const out = [buf[0]!, buf[1]!, buf[2]!];
    mat.dispose(); tEm.dispose(); tSc.dispose(); return out;
  };
  const zero = evalComp([0,0,0], [0,0,0,0], [0,0,0], 1, 1);
  const sh = evalComp([0.03,0.03,0.03], [0,0,0,0], [0,0,0], 1, 1);
  const mid = evalComp([0.18,0.18,0.18], [0,0,0,0], [0,0,0], 1, 1);
  const hi = evalComp([2.0,2.0,2.0], [0,0,0,0], [0,0,0], 1, 1);
  const peak4 = evalComp([4.0,4.0,4.0], [0,0,0,0], [0,0,0], 1, 1);
  const peak16 = evalComp([16.0,16.0,16.0], [0,0,0,0], [0,0,0], 1, 1);
  const detA = evalComp([0.4,0.2,0.05], [0,0,0,0], [0.2,0.1,0.02], 1.1, 1);
  const detB = evalComp([0.4,0.2,0.05], [0,0,0,0], [0.2,0.1,0.02], 1.1, 1);
  const lin1 = evalComp([0.2,0.2,0.2], [0,0,0,0], [0,0,0], 1, 0);
  const lin2 = evalComp([0.2,0.2,0.2], [0,0,0,0], [0,0,0], 2, 0);
  const bLamp = evalBloom([3.5, 1.8, 0.4, 1], [0.05, 0.05, 0.05]);
  const bWall = evalBloom([0, 0, 0, 0], [0.75, 0.75, 0.75]);
  const bSun = evalBloom([0, 0, 0, 0], [4.0, 3.6, 2.8]);
  // Compile worldPom specular AA helper on real WebGL2.
  const aaFn = p.pomGlsl.match(/float ashfoxSpecularAaRoughness[\\s\\S]*?\\n\\}/)![0];
  const aaProg = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3, vertexShader: vert, depthTest: false, depthWrite: false,
    fragmentShader: 'precision highp float; in vec2 vUv; out vec4 o; ' + aaFn + ' void main(){ vec3 n = normalize(vec3(sin(vUv.x * 20.0), cos(vUv.y * 20.0), 1.0)); o = vec4(ashfoxSpecularAaRoughness(0.08, normalize(vec3(0.0,0.0,1.0))), ashfoxSpecularAaRoughness(0.08, n), 0.0, 1.0); }',
  });
  quad.material = aaProg; renderer.setRenderTarget(rt); renderer.render(qScene, qCam);
  gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.FLOAT, buf);
  const aaOut = [buf[0]!, buf[1]!];
  aaProg.dispose(); rt.dispose(); quad.geometry.dispose();
  const glErr = gl.getError(); renderer.dispose();
  return { zero, sh, mid, hi, peak4, peak16, detA, detB, lin1, lin2, bLamp, bWall, bSun, aaOut, glErr };
}
`;

const runFilmResponse = async (): Promise<void> => {
  const r = await runBrowserModule<{
    zero: number[];
    sh: number[];
    mid: number[];
    hi: number[];
    peak4: number[];
    peak16: number[];
    detA: number[];
    detB: number[];
    lin1: number[];
    lin2: number[];
    bLamp: number[];
    bWall: number[];
    bSun: number[];
    aaOut: number[];
    glErr: number;
  }>(BROWSER_PROBE, { postGlsl, pomGlsl: worldPomGlsl });

  assert.equal(r.glErr, 0, 'WebGL2 film response probe error');
  assert.deepEqual(r.zero, [0, 0, 0], 'black floor must stay anchored at 0');
  assert.ok(
    r.zero[0]! < r.sh[0]! &&
      r.sh[0]! < r.mid[0]! &&
      r.mid[0]! < r.hi[0]! &&
      r.hi[0]! < r.peak4[0]! &&
      r.peak4[0]! < r.peak16[0]! &&
      r.peak16[0]! <= 1,
    `monotonic film shoulder failed: ${JSON.stringify([r.sh, r.mid, r.hi, r.peak4, r.peak16])}`,
  );
  assert.ok(r.sh[2]! > r.sh[0]!, `cool shadow split expected B > R, got ${r.sh}`);
  assert.ok(r.hi[0]! > r.hi[2]!, `warm highlight rolloff expected R > B, got ${r.hi}`);
  assert.deepEqual(r.detA, r.detB, 'equal-input film replay must be deterministic');
  assert.ok(r.lin2[0]! > r.lin1[0]!, 'bypass linear exposure must scale monotonically');
  assert.ok(
    r.bLamp[0]! > r.bLamp[1]! && r.bLamp[1]! > r.bLamp[2]! && r.bLamp[0]! > 1.0,
    `warm lamp bloom hierarchy failed: ${r.bLamp}`,
  );
  assert.ok(r.bWall[0]! < 0.001, `diffuse wall below HDR threshold must not bloom: ${r.bWall}`);
  assert.ok(r.bSun[0]! > 0.5 && r.bSun[0]! > r.bSun[2]!, `solar peak bloom failed: ${r.bSun}`);
  assert.ok(
    r.aaOut[0]! >= 0.04 && r.aaOut[1]! >= r.aaOut[0]! && r.aaOut[1]! <= 0.98,
    `subpixel specular AA failed: ${r.aaOut}`,
  );
  console.log('filmResponse: single AgX film, bloom separation, and wet GGX AA verified');
};

registerTest(runFilmResponse());
