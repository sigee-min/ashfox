import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { ShaderCoreModule } from '../../../../packages/library/sdk/shader-core/emit';
import { evaluateKernel, type GlslValue } from '../support/glslkernel';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const readRepo = (rel: string): string => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
const coreSource = (module: ShaderCoreModule): string =>
  readRepo(`packages/library/sdk/shader-core/${module}.core.glsl`);

// 7. Unity binds live stage sun and sky to water materials, including ones already bound.
{
  const cs = [
    readRepo('packages/library/sdk/unity/adapters/v6/WorldSky.cs'),
    readRepo('packages/library/sdk/unity/core/WorldChunks.cs'),
    readRepo('packages/library/sdk/unity/core/WaterAndAtmoMath.cs'),
    readRepo('packages/library/sdk/unity/adapters/v6/AdapterV6.cs'),
  ].join('\n');
  const method = (name: string): string => {
    const head = new RegExp(`\\b(?:public|private)[^\\n(]*\\b${name}\\([^)]*\\)\\s*\\{`).exec(cs);
    assert.ok(head, `${name} declared`);
    let depth = 1;
    let end = head.index + head[0].length;
    for (; depth > 0; end += 1) depth += cs[end] === '{' ? 1 : cs[end] === '}' ? -1 : 0;
    return cs.slice(head.index, end);
  };
  const stage = method('ApplyAtmosphereStage');
  assert.match(
    stage,
    /_waterSunDir = sunDir; _waterSunColor = key;\s*_waterSkyColor = zenith; _waterHorizonColor = horizon;\s*PushWaterAtmosphere\(\);/,
    'stage changes push sun/sky to water',
  );
  const push = method('PushWaterAtmosphere');
  assert.match(push, /ApplyWaterAtmosphere\(_waterMaterial\);/);
  assert.match(push, /for \(int i = _waterMaterials\.Count - 1;[\s\S]*ApplyWaterAtmosphere\(m\);/);
  const apply = method('ApplyWaterAtmosphere');
  for (const [prop, field, setter] of [
    ['_SunDir', '_waterSunDir', 'SetVector'],
    ['_SunColor', '_waterSunColor', 'SetColor'],
    ['_SkyColor', '_waterSkyColor', 'SetColor'],
    ['_HorizonColor', '_waterHorizonColor', 'SetColor'],
  ] as const) {
    assert.match(apply, new RegExp(`m\\.${setter}\\("${prop}", ${field}\\)`), `${prop} bound`);
  }
  assert.match(apply, /m\.SetFloat\("_HasOpaqueTex", WaterSceneColorFlag\(\)\)/);
  assert.match(
    apply,
    /m\.SetFloat\("_HasDepthTex", RenderPipelineFlag\("supportsCameraDepthTexture"\)\)/,
  );
  assert.match(
    method('ApplyWaterMaterialCached'),
    /_waterMaterials\.Add\(mat\);\s*ApplyWaterAtmosphere\(mat\);/,
    'late-bound water material receives the current stage',
  );
  assert.match(
    cs,
    /_waterMatSet\.Add\(r\.sharedMaterial\)\) \{ _waterMaterials\.Add\(r\.sharedMaterial\); ApplyWaterAtmosphere\(r\.sharedMaterial\); \}/,
    'scene-discovered water materials receive the current stage',
  );
  const shader = readRepo('packages/library/sdk/unity/adapters/v6/shaders/AshfoxWorldWater.shader');
  for (const prop of ['_SunDir', '_SunColor', '_SkyColor', '_HorizonColor']) {
    assert.match(shader, new RegExp(`float4 ${prop};`), `${prop} is a per-material property`);
  }
}

// 8. Unity final composite (#499): one opaque forward pass after opaques over the captured scene.
{
  const unityWater = readRepo(
    'packages/library/sdk/unity/adapters/v6/shaders/AshfoxWorldWater.shader',
  );
  const subShaders = unityWater.split(/\n {4}SubShader\n/).slice(1);
  assert.equal(subShaders.length, 2, 'URP and Built-in SubShaders');
  const states = subShaders.map((sub) => {
    assert.match(sub, /"Queue"="Transparent"/, 'drawn after opaques');
    const passes = [...sub.matchAll(/\n {8}Pass\n[\s\S]*?ENDHLSL/g)].map((m) => m[0]);
    const urp = sub.includes('UniversalPipeline');
    assert.equal(passes.length, urp ? 2 : 1);
    if (urp) {
      assert.match(passes[1]!, /DepthNormals[\s\S]*ZWrite On[\s\S]*return float4\(n, 0\.0\);/);
      assert.doesNotMatch(passes[1]!, /ashfoxSsrReceiverWeight/);
    }
    const pass = passes[0]!;
    for (const state of ['Blend Off', 'ZWrite On', 'Cull Off'])
      assert.match(pass, new RegExp(state));
    assert.doesNotMatch(pass, /Cull (Back|Front)/, 'underwater camera sees the upward water quad');
    return {
      urp: /"RenderPipeline"="UniversalPipeline"/.test(sub),
      lightMode: /"LightMode"="(\w+)"/.exec(pass)?.[1],
      frag: /#pragma fragment (\w+)/.exec(pass)?.[1],
      grab: /GrabPass \{ "(\w+)" \}\s*Pass/.exec(sub)?.[1],
      blendOff: /Blend Off/.test(pass),
      zWrite: /ZWrite On/.test(pass),
    };
  });
  assert.deepEqual(
    states.map(({ urp, lightMode, frag, grab }) => ({
      urp,
      lightMode,
      frag,
      grab,
    })),
    [
      {
        urp: true,
        lightMode: 'UniversalForward',
        frag: 'fragUrp',
        grab: undefined,
      },
      {
        urp: false,
        lightMode: undefined,
        frag: 'fragBuiltin',
        grab: '_AshfoxWaterGrab',
      },
    ],
  );
  const sourceOf = new Map(
    [
      ...unityWater.matchAll(
        /float4 (\w+)\(v2f i\) : SV_Target \{ return float4\(ashfoxWaterShade\(i, ([^;]+)\), 1\.0\); \}/g,
      ),
    ].map((m) => [m[1]!, m[2]!]),
  );
  assert.equal(
    sourceOf.get('fragUrp'),
    'step(0.5, _HasOpaqueTex)',
    'URP samples the opaque texture',
  );
  assert.equal(sourceOf.get('fragBuiltin'), '2.0', 'Built-in samples the named GrabPass');
  assert.match(
    unityWater,
    /if \(sceneSource > 1\.5\) \{[\s\S]*?tex2Dlod\(_AshfoxWaterGrab, [\s\S]*?\}\s*return tex2Dlod\(_CameraOpaqueTexture, /,
  );

  // Kernel arithmetic of the shipped composite at 2 m chromatic optical depth.
  const optics = coreSource('waterOptics');
  const vec = (value: GlslValue): readonly number[] => value as readonly number[];
  const close = (actual: readonly number[], expected: readonly number[], label: string) =>
    actual.forEach((x, i) => assert.ok(Math.abs(x - expected[i]!) < 1e-9, `${label}: ${actual}`));
  const transmit = vec(evaluateKernel(optics, 'ashfoxBeerLambert', [[0.45, 0.09, 0.05], 2]));
  const inScatter = [0.02, 0.05, 0.06];
  const reflSky = [0.5, 0.6, 0.7];
  const shade = (
    bed: readonly number[],
    behind: readonly number[],
    f: number,
    coverage: number,
  ) => {
    const body = vec(
      evaluateKernel(optics, 'ashfoxBeerLambertBody', [[...bed], inScatter, [...transmit]]),
    );
    const col = vec(
      evaluateKernel(optics, 'ashfoxWaterComposite', [[...body], reflSky, [...transmit], f, 1, 1]),
    );
    return vec(
      evaluateKernel(optics, 'ashfoxWaterSceneComposite', [[...col], [...behind], coverage]),
    );
  };
  const exact = (bed: readonly number[], f: number) =>
    bed.map(
      (b, i) => (b * transmit[i]! + inScatter[i]! * (1 - transmit[i]!)) * (1 - f) + reflSky[i]! * f,
    );
  const displacedBed = [0.8, 0.5, 0.2];
  const undisplacedBed = [0.1, 0.9, 0.6];
  for (const f of [0, 0.02, 0.4, 0.96]) {
    close(shade(displacedBed, undisplacedBed, f, 1), exact(displacedBed, f), `scene F=${f}`);
    // Missing scene colour: the opaque lit bed colour composites through the same exact kernel.
    const litBed = [0.04, 0.12, 0.1];
    close(shade(litBed, litBed, f, 1), exact(litBed, f), `opaque bed F=${f}`);
  }
  const partial = shade(displacedBed, undisplacedBed, 0.4, 0.6);
  close(
    partial,
    exact(displacedBed, 0.4).map((c, i) => c * 0.6 + undisplacedBed[i]! * 0.4),
    'underwater coverage reveals the undisplaced scene',
  );
  const white = shade([1, 1, 1], [1, 1, 1], 0, 1);
  assert.ok(white[0]! < white[2]! - 0.1, `per-channel extinction, not a scalar: ${white}`);

  // Overlap: nearer and farther water surfaces over one opaque pixel, drawn in either order through
  // the parsed blend/depth state. The scene is captured before water, so the closest surface wins.
  const near = { z: 0.3, rgb: shade(displacedBed, undisplacedBed, 0.4, 1) };
  const far = { z: 0.7, rgb: shade(undisplacedBed, undisplacedBed, 0.02, 1) };
  for (const state of states) {
    for (const order of [
      [near, far],
      [far, near],
    ]) {
      const px = order.reduce(
        (acc, draw) =>
          draw.z <= acc.z
            ? {
                z: state.zWrite ? draw.z : acc.z,
                rgb: state.blendOff ? draw.rgb : acc.rgb,
              }
            : acc,
        { z: 1, rgb: undisplacedBed as readonly number[] },
      );
      close(px.rgb, near.rgb, `${state.frag} closest water surface wins`);
    }
  }
}

// 9. Unity requests the URP camera opaque texture and degrades once, loudly, when it is missing.
{
  const cs = readRepo('packages/library/sdk/unity/adapters/v6/AdapterV6.cs');
  const body = (name: string): string => {
    const start = cs.search(new RegExp(`private (?:static )?\\w+ ${name}\\(\\)`));
    assert.ok(start > 0, `${name} declared`);
    return cs.slice(start, cs.indexOf('\n        }\n', start));
  };
  const flag = body('WaterSceneColorFlag');
  assert.match(flag, /currentRenderPipeline == null\) return 1f;/, 'Built-in uses the GrabPass');
  assert.match(
    flag,
    /if \(configured < 0 && !_waterSceneColorWarned\)\s*\{\s*_waterSceneColorWarned = true;\s*Debug\.LogWarning\("Ashfox: water needs the URP camera opaque texture/,
  );
  assert.equal(flag.match(/Debug\.Log/g)?.length, 1, 'one diagnostic');
  const require = body('RequireUrpCameraColorTextures');
  assert.match(require, /GetProperty\("requiresColorTexture"\)/);
  assert.match(require, /prop\.SetValue\(data, true\);/);
  assert.match(require, /var cams = new Camera\[count\];\s*count = Camera\.GetAllCameras\(cams\);/);
}
