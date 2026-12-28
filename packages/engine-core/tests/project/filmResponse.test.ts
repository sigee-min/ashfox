import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { atmosphereFromLook } from '../../../../packages/library/sdk/spec/lookAtmosphere';
import * as lookWire from '../../../../packages/library/sdk/spec/lookWire';
import { POST_BLOOM } from '../../../../packages/library/sdk/spec/post';
import { resolveLook } from '../../src/compiler/look/resolve';
import { presetSchemas } from '../../src/project/world/presetSchema';
import { runBrowserModule, THREE_TEST_PRELUDE } from '../support/chromeHarness';
import { registerTest } from '../support/pending';

const read = (p: string) => fs.readFileSync(path.resolve(__dirname, '../../../..', p), 'utf8');
const postGlsl = read('packages/library/sdk/three/adapters/v185/shaders/post.glsl');
const pomGlsl = read('packages/library/sdk/three/adapters/v185/shaders/worldPom.glsl');

// Hard-cut invariants: deleted tone-curve hacks and duplicate shader variance boost.
assert.ok(!postGlsl.includes('toeLift') && !postGlsl.includes('shadowToe'), 'old film hacks');
assert.ok(
  !pomGlsl.includes('ashfoxSpecularAaRoughness') && !pomGlsl.includes('wetFilm'),
  'wet GGX',
);
// Real Chrome WebGL2 table-driven probe: neutral AgX shoulder, determinism, and bloom separation.
const BROWSER_PROBE = `
import * as THREE from 'three';
${THREE_TEST_PRELUDE}
export async function run(p: { postGlsl: string }) {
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
    uGradeSaturation: { value: 1 }, uGradeShadowFade: { value: 0 }, uGradeHighlightFade: { value: 0 }, uGradeContrast: { value: 1 },
    uUseGtao: { value: 1 }, uUseSsr: { value: 0 }, uUseBloom: { value: 1 }, uUseAgx: { value: 1 }, uUseTaa: { value: 0 },
    uUseAutoExposure: { value: 0 }, uUseShafts: { value: 0 }, uDebugView: { value: 0 },
  });
  const compCases: [number | number[], number[], number, number][] = [[0,[0,0,0],1,1],[0.03,[0,0,0],1,1],[0.18,[0,0,0],1,1],[2,[0,0,0],1,1],[4,[0,0,0],1,1],[16,[0,0,0],1,1],[[0.4,0.2,0.05],[0.2,0.1,0.02],1.1,1],[[0.4,0.2,0.05],[0.2,0.1,0.02],1.1,1],[0.2,[0,0,0],1,0],[0.2,[0,0,0],2,0],[1,[0,0,0],4,1]];
  const comp = compCases.map(([rgb, bl, ev, agx]) => {
    cMat.uniforms.uSceneColorTex!.value = cMat.uniforms.uTaaTex!.value = tex(v4(rgb));
    cMat.uniforms.uBloomTex!.value = tex(v4(bl)); cMat.uniforms.uExposureMul!.value = ev; cMat.uniforms.uUseAgx!.value = agx;
    return render(cMat);
  });
  for (const tint of [[1,.06,.06], [.45,.03,1], [.02,.65,1], [1,1,1]]) {
    let last = 0, hue: number[] | undefined;
    cMat.uniforms.uSceneColorTex!.value = tex(v4(tint.map(x => x * .5), .5));
    for (const peak of [.25, 1, 2, 4, 8, 16, 64, 256]) {
      cMat.uniforms.uExposureMul!.value = peak;
      const rgb = render(cMat).map(x => 2 * x);
      const low = Math.min(...rgb), chroma = Math.max(...rgb) - low;
      const light = .2126 * rgb[0]! + .7152 * rgb[1]! + .0722 * rgb[2]!;
      const label = 'HDR ' + tint + ' at ' + peak + ': ' + rgb;
      ok(buf[3] === .5 && low >= 0 && Math.max(...rgb) <= 1 && light >= last, label);
      last = light;
      if (tint[1] === 1) ok(chroma < .001, label);
      else {
        if (peak === 2) hue = rgb.map(x => (x - low) / chroma);
        ok(chroma > (peak <= 64 ? .20 : .15) &&
          (!hue || rgb.every((x,i) => Math.abs((x - low) / chroma - hue![i]!) < .13)), label);
      }
    }
  }
  const bMat = mk(core + '\\n' + sec(p.postGlsl, 'bloomExtractFrag'), { uSceneColorTex: { value: zero4 }, uExposureTex: { value: zero4 }, uThreshold: { value: ${POST_BLOOM.onset + POST_BLOOM.knee} }, uKnee: { value: ${POST_BLOOM.knee} }, uExposureMul: { value: 1 } });
  const bloomCases: [number | number[], number][] = [[[3.5,1.8,0.4],1],[0.5,2],[[4,3.6,2.8],1],[[1,0.9,0.7],4]];
  const bloom = bloomCases.map(([rgb, gain]) => { bMat.uniforms.uSceneColorTex!.value = tex(v4(rgb)); bMat.uniforms.uExposureMul!.value = gain; return render(bMat); });
  [cMat, bMat].forEach((m) => m.dispose()); trash.forEach((t) => t.dispose()); rt.dispose(); geo.dispose();
  const glErr = gl.getError(); r.dispose();
  return { comp, bloom, glErr };
}`;

registerTest(
  runBrowserModule<{ comp: number[][]; bloom: number[][]; glErr: number }>(
    BROWSER_PROBE,
    { postGlsl },
    path.resolve(__dirname, '../support'),
  ).then(({ comp, bloom: [bL, bW, bS, split], glErr }) => {
    const [z, , mid, , , , detA, detB, lin1, lin2] = comp;
    assert.equal(glErr, 0, 'WebGL2 film response probe error');
    assert.deepEqual(z, [0, 0, 0], 'black floor must stay anchored at 0');
    const ramp = comp.slice(0, 6).map((c) => c[0]!);
    assert.ok(ramp.every((v, i) => !i || v > ramp[i - 1]!) && ramp[5]! <= 1, `shoulder ${ramp}`);
    assert.ok(
      Math.abs(mid![0]! - 0.5005) < 1e-3 && Math.abs(mid![0]! - mid![2]!) < 1e-3,
      `neutral AgX mid=${mid}`,
    );
    assert.deepEqual(detA, detB, 'equal-input film replay must be deterministic');
    assert.ok(lin2![0]! > lin1![0]!, 'bypass linear exposure must scale monotonically');
    assert.deepEqual(comp[10], comp[4], 'equal exposed radiance must reach the same AgX value');
    assert.deepEqual(split, bS, 'bloom must depend on exposed radiance alone');
    assert.ok(bL![0]! > bL![1]! && bL![1]! > bL![2]! && bL![0]! > 1, `lamp bloom ${bL}`);
    assert.ok(bW![0]! < 0.001 && bS![0]! > 0.5 && bS![0]! > bS![2]!, `wall/sun ${bW} ${bS}`);
    console.log('filmResponse: single neutral AgX film and bloom separation verified');
  }),
);

// grade_contrast from the look source, over the wire, into a real post-graph frame.
const at = { offset: 0, line: 1, column: 1 };
const preset = { kind: 'design' as const, alias: 'ex', path: './ex.ashfox', design: 'Example' };
const look = (value: string) => {
  const source = presetSchemas.look_preset.example.replace(/grade_contrast = 1;/, value);
  return resolveLook({ preset, span: { start: at, end: at } }, 'w', () => source).look;
};
const rows = { '': 1, 'grade_contrast = 0.5;': 0.5, 'grade_contrast = 2;': 2 };
for (const [value, contrast] of Object.entries(rows))
  assert.equal(lookWire.readResolvedLook(look(value)).grade.contrast, contrast);
for (const bad of [0.49, 2.01]) {
  assert.throws(
    () => look(`grade_contrast = ${bad};`),
    (e: { diagnostics: { message: string; location: { file: string; line: number } }[] }) => {
      const [{ message, location: l }] = e.diagnostics as [(typeof e.diagnostics)[number]];
      return l.file === 'ex.ashfox' && l.line === 29 && /grade_contrast/.test(message);
    },
  );
  const wide = look('');
  const grade = { ...wide.grade, contrast: bad };
  assert.throws(() => lookWire.readResolvedLook({ ...wide, grade }), /contrast/);
}

const FRAME_PROBE = `
import * as THREE from 'three';
import { AshfoxPostGraph } from '../../../../packages/library/sdk/three/adapters/v185';
${THREE_TEST_PRELUDE}
export async function run(colors: number[][]) {
  const r = new THREE.WebGLRenderer(); r.setSize(8, 8); failOnShaderError(r);
  const graph = new AshfoxPostGraph(r, 'high'), cam = new THREE.PerspectiveCamera(50, 1, 0.1, 20);
  const mat = new THREE.MeshBasicMaterial(), quad = new THREE.Mesh(new THREE.PlaneGeometry(4, 4), mat);
  const scene = new THREE.Scene().add(quad), px = new Uint8Array(4), gl = r.getContext();
  cam.position.z = 1;
  const passes = { gtao: false, ssr: false, bloom: false, agx: true };
  return [undefined, 1, 0.5, 2, undefined].map((contrast) => colors.map((c) => {
    mat.color.setRGB(c[0]!, c[1]!, c[2]!);
    const filmGrade = contrast === undefined ? undefined : { contrast };
    graph.render(scene, cam, { cameraCut: true, taa: false, passes, filmGrade });
    gl.readPixels(4, 4, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    return [px[0]!, px[1]!, px[2]!];
  }));
}`;
const ramp = [0, 0.02, 0.03, 0.045, 0.07, 0.18, 1, 4, 16].map((v) => [v, v, v]);
// The gray ramp, then saturated sky blue, a bright window and fire.
const probes = [...ramp, [0.03, 0.2, 2], [3, 2.4, 1.4], [16, 5, 0.6]];
const hue = (rgb: number[]) => {
  const [r, g, b] = rgb.map((v) => ((v / 255 + 0.055) / 1.055) ** 2.4) as [number, number, number];
  return (Math.atan2(Math.sqrt(3) * (g - b), 2 * r - g - b) * 180) / Math.PI;
};

registerTest(
  runBrowserModule<number[][][], number[][]>(
    FRAME_PROBE,
    probes,
    path.resolve(__dirname, '../support'),
  ).then(([omitted, neutral, soft, hard, reset]) => {
    assert.deepEqual(neutral, omitted, 'contrast 1 is the identity');
    assert.deepEqual(reset, omitted, 'a look without contrast resets the last one');
    for (const frame of [soft!, hard!]) {
      assert.deepEqual(frame[0], [0, 0, 0], 'black stays black');
      const grays = frame.slice(0, ramp.length).map((c) => c[0]!);
      assert.ok(grays.every((v, i) => !i || v > grays[i - 1]!));
      frame.slice(ramp.length).forEach((after, i) => {
        const before = omitted![ramp.length + i]!;
        assert.ok(Math.abs(hue(after) - hue(before)) < 5, `hue ${before} -> ${after}`);
        assert.ok(after[2]! < 255, `highlight keeps detail ${after}`);
      });
    }
    const [shadow, bright] = [4, 6];
    assert.ok(hard![shadow]![0]! < omitted![shadow]![0]!, 'deeper shadow');
    assert.ok(hard![bright]![0]! > omitted![bright]![0]!, 'brighter highlight');
    assert.ok(soft![shadow]![0]! > omitted![shadow]![0]!, 'lifted shadow');
  }),
);
