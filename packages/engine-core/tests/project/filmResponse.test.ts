import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_POST_FILM_GRADE,
  POST_QUALITY_TIERS,
} from '../../../../packages/library/sdk/spec/post';
import { computeGradeTint } from '../../../../packages/library/sdk/three/core/worldAtmoMath';
import { runBrowserModule, THREE_TEST_PRELUDE } from '../support/chromeHarness';
import { registerTest } from '../support/pending';

const read = (p: string) => fs.readFileSync(path.resolve(__dirname, '../../../..', p), 'utf8');
const postGlsl = read('packages/library/sdk/three/adapters/v185/shaders/post.glsl');
const pomGlsl = read('packages/library/sdk/three/adapters/v185/shaders/worldPom.glsl');
const moody = read('packages/library/std/core/look/presets.ashfox').split('OvercastMoody')[1]!;
const tintOf = (k: string) => {
  const h = moody.match(new RegExp(`${k} = #([0-9a-f]{6})`))![1]!;
  const out = { x: 1, y: 1, z: 1 };
  computeGradeTint(
    [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)) as [number, number, number],
    out,
  );
  return [out.x, out.y, out.z];
};

// Hard-cut invariants: deleted tone-curve/bloom hacks, wet GGX AA helper, and tier bloom specs.
assert.ok(!postGlsl.includes('toeLift') && !postGlsl.includes('shadowToe'), 'old film hacks');
assert.ok(!postGlsl.includes('clamp(uBlendWeight, 0.0, 1.0)) * 1.18'), '1.18 bloom inflation');
assert.ok(pomGlsl.includes('ashfoxSpecularAaRoughness') && pomGlsl.includes('wetFilm'), 'wet GGX');
for (const t of ['ultra', 'high', 'balanced', 'mobile'] as const) {
  const s = POST_QUALITY_TIERS[t];
  const ok =
    t === 'mobile'
      ? !s.enabled && s.bloomIntensity === 0
      : s.enabled && s.bloomThreshold > 0.3 && s.bloomThreshold < 0.6 && s.bloomIntensity > 0.5;
  assert.ok(ok, `${t}: ${JSON.stringify(s)}`);
}

// Real Chrome WebGL2 table-driven probe: AgX shoulder, split tone, determinism, bloom, specular AA.
const BROWSER_PROBE = `
import * as THREE from 'three';
${THREE_TEST_PRELUDE}
export async function run(p: { postGlsl: string; pomGlsl: string; warm: number[]; cool: number[]; grade: typeof DEFAULT_POST_FILM_GRADE }) {
  const r = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
  r.setSize(4, 1); failOnShaderError(r);
  const gl = r.getContext(), buf = new Float32Array(4), trash: THREE.Texture[] = [];
  const sec = (s: string, n: string) => s.split('// @section ' + n)[1]!.split('// @section ')[0]!;
  const core = sec(p.postGlsl, 'postCore'), vert = sec(p.postGlsl, 'quadVert');
  const tex = (c: number[]) => {
    const t = new THREE.DataTexture(new Float32Array(c), 1, 1, THREE.RGBAFormat, THREE.FloatType);
    t.minFilter = t.magFilter = THREE.NearestFilter; t.needsUpdate = true; trash.push(t); return t;
  };
  const v4 = (x: number | number[], a = 1) => Array.isArray(x) ? [...x, a] : [x, x, x, a];
  const geo = new THREE.BufferGeometry()
    .setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1,-1,0,3,-1,0,-1,3,0]), 3))
    .setAttribute('uv', new THREE.BufferAttribute(new Float32Array([0,0,2,0,0,2]), 2));
  const quad = new THREE.Mesh(geo), sc = new THREE.Scene().add(quad);
  const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const rt = new THREE.WebGLRenderTarget(1, 1, { type: THREE.FloatType, format: THREE.RGBAFormat });
  const render = (m: THREE.ShaderMaterial) => {
    quad.material = m; r.setRenderTarget(rt); r.render(sc, cam);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.FLOAT, buf); return [buf[0]!, buf[1]!, buf[2]!];
  };
  const mk = (frag: string, uniforms: Record<string, { value: unknown }>) =>
    new THREE.ShaderMaterial({ glslVersion: THREE.GLSL3, vertexShader: vert, fragmentShader: frag, depthTest: false, depthWrite: false, uniforms });
  const [dn, mt, zero4, ao, half] = [tex([0,0,1,5]), tex([0.5,0,0,1]), tex([0,0,0,0]), tex([1,5,0,1]), new THREE.Vector2(1, 1)];
  const cMat = mk(core + '\\n' + sec(p.postGlsl, 'compositeFrag'), {
    uSceneColorTex: { value: zero4 }, uDepthNormalTex: { value: dn }, uMaterialTex: { value: mt }, uEmissiveTex: { value: zero4 },
    uGtaoTex: { value: ao }, uSsrTex: { value: zero4 }, uBloomTex: { value: zero4 }, uHistoryTex: { value: zero4 },
    uVelocityTex: { value: zero4 }, uTaaTex: { value: zero4 }, uExposureTex: { value: zero4 }, uShaftTex: { value: zero4 },
    uShaftHalfTexel: { value: half }, uShaftSigmaM: { value: 1 }, uShaftIntensity: { value: 0 }, uCameraFar: { value: 200 },
    uExposureMul: { value: 1 }, uBloomIntensity: { value: 0.82 }, uIndirectShare: { value: 0.9 }, uVignetteStrength: { value: 0 },
    uUseGtao: { value: 1 }, uUseSsr: { value: 0 }, uUseBloom: { value: 1 }, uUseAgx: { value: 1 }, uUseTaa: { value: 0 },
    uUseAutoExposure: { value: 0 }, uUseShafts: { value: 0 }, uDebugView: { value: 0 },
    uGradeWarm: { value: new THREE.Vector3(...p.warm) }, uGradeCool: { value: new THREE.Vector3(...p.cool) },
    uGradeSaturation: { value: p.grade.saturation }, uGradeShadowFade: { value: p.grade.shadowFade }, uGradeHighlightFade: { value: p.grade.highlightFade },
  });
  const compCases: [number | number[], number[], number, number][] = [[0,[0,0,0],1,1],[0.03,[0,0,0],1,1],[0.18,[0,0,0],1,1],[2,[0,0,0],1,1],[4,[0,0,0],1,1],[16,[0,0,0],1,1],[[0.4,0.2,0.05],[0.2,0.1,0.02],1.1,1],[[0.4,0.2,0.05],[0.2,0.1,0.02],1.1,1],[0.2,[0,0,0],1,0],[0.2,[0,0,0],2,0]];
  const comp = compCases.map(([rgb, bl, ev, agx]) => {
    cMat.uniforms.uSceneColorTex!.value = cMat.uniforms.uTaaTex!.value = tex(v4(rgb));
    cMat.uniforms.uBloomTex!.value = tex(v4(bl)); cMat.uniforms.uExposureMul!.value = ev; cMat.uniforms.uUseAgx!.value = agx;
    return render(cMat);
  });
  const bMat = mk(core + '\\n' + sec(p.postGlsl, 'bloomExtractFrag'), { uEmissiveTex: { value: zero4 }, uSceneColorTex: { value: zero4 }, uThreshold: { value: 0.38 }, uKnee: { value: 0.38 }, uSceneThreshold: { value: 1.25 }, uSceneKnee: { value: 0.45 } });
  const bloomCases: [number[], number | number[]][] = [[[3.5,1.8,0.4,1],0.05],[[0,0,0,0],0.75],[[0,0,0,0],[4,3.6,2.8]]];
  const bloom = bloomCases.map(([em, rgb]) => { bMat.uniforms.uEmissiveTex!.value = tex(em); bMat.uniforms.uSceneColorTex!.value = tex(v4(rgb)); return render(bMat); });
  const aaFn = p.pomGlsl.match(/float ashfoxSpecularAaRoughness[\\s\\S]*?\\n\\}/)![0];
  const aaMat = mk('precision highp float; in vec2 vUv; out vec4 o; ' + aaFn + ' void main(){ vec3 n = normalize(vec3(sin(vUv.x * 20.0), cos(vUv.y * 20.0), 1.0)); o = vec4(ashfoxSpecularAaRoughness(0.08, normalize(vec3(0.0,0.0,1.0))), ashfoxSpecularAaRoughness(0.08, n), 0.0, 1.0); }', {});
  const aa = render(aaMat);
  [cMat, bMat, aaMat].forEach((m) => m.dispose()); trash.forEach((t) => t.dispose()); rt.dispose(); geo.dispose();
  const glErr = gl.getError(); r.dispose();
  return { comp, bloom, aa, glErr };
}`;

registerTest(
  runBrowserModule<{ comp: number[][]; bloom: number[][]; aa: number[]; glErr: number }>(
    BROWSER_PROBE,
    {
      postGlsl,
      pomGlsl,
      warm: tintOf('grade_warm'),
      cool: tintOf('grade_cool'),
      grade: DEFAULT_POST_FILM_GRADE,
    },
  ).then(({ comp, bloom: [bL, bW, bS], aa, glErr }) => {
    const [z, sh, , hi, , , detA, detB, lin1, lin2] = comp;
    assert.equal(glErr, 0, 'WebGL2 film response probe error');
    assert.deepEqual(z, [0, 0, 0], 'black floor must stay anchored at 0');
    const ramp = comp.slice(0, 6).map((c) => c[0]!);
    assert.ok(ramp.every((v, i) => !i || v > ramp[i - 1]!) && ramp[5]! <= 1, `shoulder ${ramp}`);
    assert.ok(sh![2]! > sh![0]! && hi![0]! > hi![2]!, `split tone sh=${sh} hi=${hi}`);
    assert.deepEqual(detA, detB, 'equal-input film replay must be deterministic');
    assert.ok(lin2![0]! > lin1![0]!, 'bypass linear exposure must scale monotonically');
    assert.ok(bL![0]! > bL![1]! && bL![1]! > bL![2]! && bL![0]! > 1, `lamp bloom ${bL}`);
    assert.ok(bW![0]! < 0.001 && bS![0]! > 0.5 && bS![0]! > bS![2]!, `wall/sun ${bW} ${bS}`);
    assert.ok(aa[0]! >= 0.04 && aa[1]! >= aa[0]! && aa[1]! <= 0.98, `specular AA ${aa}`);
    console.log('filmResponse: single AgX film, bloom separation, and wet GGX AA verified');
  }),
);
