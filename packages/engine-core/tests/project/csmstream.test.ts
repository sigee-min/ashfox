import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  LOD_REFERENCE_SCALE_PX,
  LOOK_QUALITY_TIERS,
  type LookQualityTier,
} from '../../../../packages/library/sdk/spec/look';
import * as sv from '../../../../packages/library/sdk/spec/sunVisibility/index';
import sunVisVectors from '../../../../packages/library/sdk/spec/sunVisibility/vectors.json';
import { emitSunVisibilityShader } from '../../../../packages/library/sdk/shader-core/sunVisibility/emit';
import { selectLodTierByProjectedError } from '../../../../packages/library/sdk/three/core/lodSelect';
import * as THREE from 'three';
import { runBrowserModule } from '../support/chromeHarness';
import { registerTest } from '../support/pending';
import { CSM_PAGE, CSM_RENDERER, worldState } from '../support/csm';

const BROWSER_CSM_TIERS = `
${CSM_PAGE}
export async function run(arg: { worldState: any }) {
  ${CSM_RENDERER}
  {
    const warmScene = new THREE.Scene(), warmRoot = new THREE.Group();
    warmRoot.userData.worldMeta = { worldState: arg.worldState };
    warmScene.add(warmRoot);
    const warmBox = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial());
    warmRoot.add(warmBox);
    const pool = createWorldLighting(warmRoot, arg.worldState, { maxLights: 1, shadowLights: 1 });
    expCam.position.set(0, 0, 5); expCam.lookAt(0, 0, 0);
    const warmAtmo = createAshfoxWorldAtmosphere(warmScene, renderer, { quality: 'mobile' });
    warmAtmo.attach(warmRoot, expCam); warmAtmo.setEnabled(true); warmAtmo.update(expCam, 0.1);
    renderer.render(warmScene, expCam);
    // Keep the eye outside. Only the enclosure of the same lamp changes around the receiver.
    const linear = new THREE.WebGLRenderTarget(64,48,{ type: THREE.FloatType });
    renderer.setRenderTarget(linear);
    const sample = () => {
      renderer.render(warmScene, expCam);
      const pixel = new Float32Array(4);
      renderer.readRenderTargetPixels(linear,32,24,1,1,pixel);
      return pixel[0]!;
    };
    const red = (wall?: number, room?: string, live = false) => {
      const lamp = { ...arg.worldState.nightLights[0], position: [0, 0, 2], intensity: 80,
        enclosure: { min: [-2, -2, wall], max: [2, 2, 3] } };
      const source = room ? { ...lamp, id: 'house/bulb', room, shadow: true, flicker: 0 } : lamp;
      pool.setLights(wall === undefined ? {} : { interiorLights: [source] });
      if (live) warmAtmo.update(expCam, 0);
      else warmAtmo.updateStill(expCam);
      return sample();
    };
    for (const [sunElevationDeg,scale] of [[-2,1],[4,1.34538241],[12,112.155008],[48,996.76294]]) {
      warmAtmo.setStage({ ...arg.worldState.timeStages[0], sunElevationDeg }); red(-1);
      let power = 0; pool.forEachPointLight(light => power = light.intensity);
      ok(Math.abs(power * scale - 80) < 1e-4, 'candela ' + [sunElevationDeg, power]);
    }
    const outside = red(1), inside = red(-1);
    ok(inside > outside, 'enclosed lamp leaked through wall: ' + [inside, outside]);
    const room = { id: 'hall', clear: [-32,-32,-32,32,32,48], occluders: [], emitters: [] };
    const window = { outward: [0,0,1], rect: [-16,-16,48,16,16,64], beyond: 'exterior',
      blockers: [], transmits: true, clearArea: 1024 };
    const measure = (openings, upper = [], on = false, overrides = {}) => {
      const interior = { origin: [0,0,0], rooms: [{ ...room, openings, ...overrides }, ...upper] };
      pool.rooms.setRooms([{ interior, matrix: new THREE.Matrix4() }], 1);
      return red(on ? -1 : undefined);
    };
    const lit = measure([], [], true), sealed = measure([]);
    for (const width of [32,256]) {
      const lamp = (...occluders) => measure([], [], true, { occluders, clear: [-width,-32,-32,width,32,48] });
      // The sample is behind stone but the visible face misses it. A second stone covers the face.
      const edge = [2,2,11,10,6,13];
      ok(lamp(edge) > 0 && lamp(edge, [0,0,11,2,2,13]) === 0, 'partial blocker ' + width);
      // Moving the stone one cell away leaves this receiver on its cached centre ray.
      ok(lamp([2,2,17,10,6,19]) === 0, 'adjacent mask ' + width);
    }
    const open = measure([window]);
    const half = measure([{ ...window, blockers: [[0,-16,48,16,16,64]], clearArea: 512 }]);
    ok(sealed === 0 && lit > 0 && open > half && half > 0, 'room light ' + [sealed,lit,open,half]);
    const upper = [{ ...room, id: 'loft', clear: [-32,48,-32,32,96,48],
      openings: [{ ...window, rect: [-16,48,48,16,80,64] }] }];
    const stair = { ...window, kind: 'stair', treads: [], recesses: [], outward: [0,1,0], beyond: 'loft', rect: [-16,32,0,16,48,32] };
    const stairs = measure([stair], upper);
    const tread = [-16,16,-16,16,20,32];
    const shadow = measure([{ ...stair, treads: [tread] }], upper);
    const side = [20,24,16,24,28,20];
    for (const treads of [[side,side,side,side,tread], [tread,side,side,side,side]]) {
      ok(measure([{ ...stair, treads }], upper) === shadow, 'stair shadow behind clear steps');
    }
    const face = measure([{ ...stair, treads: [[-16,-16,-16,16,16,8]] }], upper, true);
    ok(face > stairs && stairs > shadow && shadow > 0, 'tread lighting ' + [face,shadow,stairs]);
    const cut = measure([{ ...stair, blockers: [[0,32,0,16,48,32]], clearArea: 512 }], upper);
    ok(stairs > cut && cut > 0 && measure([], upper) === 0, 'stair light ' + [stairs,cut]);
    // The resident receiver stays lit even beyond the camera's point-light pool.
    const hall = { ...room, openings: [], emitters: [{ id: 'other', defaultOn: true }] };
    const lights = ['bulb', 'other'].map(id => ({ id, room: hall.id }));
    const house = { id: 'house', interior: { origin: [0,0,0], rooms: [hall] }, lights,
      matrix: new THREE.Matrix4() };
    pool.rooms.setRooms([{ ...house, interior: { ...house.interior, rooms: [
      { ...hall, clear: [-32,-32,16,32,32,48] },
      { ...hall, id: 'next', clear: [-32,-32,-32,32,32,16], emitters: [] }] } }], 1);
    ok(red(1, 'hall') === 0, 'sealed neighbor received the lamp');
    // One point slot. The other lamp uses the receiver behind the same closed wall.
    pool.setLights({ interiorLights: lights.map(({ id }, i) => ({
      ...arg.worldState.nightLights[0], id: 'house/' + id, room: 'hall', position: [i,0,2],
      enclosure: { min: [-2,-2,1], max: [2,2,3] } })) });
    const eye = expCam.clone();
    for (const x of [0,1,0]) {
      eye.position.set(x,0,2.1); eye.updateMatrixWorld();
      for (let frame = 0; frame < 14; frame++) {
        warmAtmo.update(eye, .15);
        ok(sample() === 0, 'sealed neighbor during transfer ' + [x,frame]);
      }
      let owner; pool.forEachPointLight(l => { owner = l; });
      ok(owner?.position.x === x && owner.shadow.intensity === 1, 'room owner ' + x);
    }
    pool.rooms.setRooms([house], 1);
    // An opaque caster between lamp and receiver hides only the direct component.
    warmAtmo.setStage(arg.worldState.timeStages[2]);
    warmBox.receiveShadow = true;
    const shade = new THREE.Mesh(new THREE.BoxGeometry(.6,.6,.2),
      new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false }));
    shade.position.z = 1.25; shade.castShadow = true; warmRoot.add(shade);
    // Reverse shading normals at the same pixel to measure the return alone.
    const normals = warmBox.geometry.getAttribute('normal');
    const flip = () => {
      for (let i = 0; i < normals.count; i++) normals.setZ(i, -normals.getZ(i));
      normals.needsUpdate = true;
    };
    ok(red() === 0, 'unpowered room received light');
    flip(); const bounce = red(-2, 'hall'); flip();
    const still = sample();
    ok(Math.abs(still - bounce) < bounce * .001, 'still shadow return ' + [bounce,still]);
    // Switch the lamp off and back on in live playback to exercise the initial fade.
    red();
    const cold = red(-2, 'hall', true), fade = [];
    for (let i = 0; i < 10; i++) {
      warmAtmo.update(expCam, 0);
      pool.renderPointShadows(renderer, warmScene, expCam);
      fade.push(sample());
    }
    ok(bounce > 0 && Math.abs(fade.at(-1)! - bounce) < bounce * .001 &&
      fade.some(x => x > bounce && x < cold), 'shadow return ' + [bounce,cold,...fade]);
    warmRoot.remove(shade); shade.geometry.dispose(); shade.material.dispose();
    expCam.position.z = 87; expCam.fov = 2; expCam.updateProjectionMatrix();
    const distant = red(-2, 'hall');
    ok(distant > red(), 'unswitched room light ' + distant);
    pool.rooms.setRooms([{ ...house, interior: { ...house.interior, rooms: [
      { ...hall, occluders: [[-32,-32,16,32,32,20]] }] } }], 1);
    ok(red(-2, 'hall') === red(), 'wall did not block the lamp');
    const twin = { ...house, id: 'twin', matrix: new THREE.Matrix4().makeTranslation(12,0,0) };
    const active = lights.map(({ id }, i) => ({
      ...arg.worldState.nightLights[0], id: 'house/' + id, room: 'hall', position: [0,0,i ? 2 : -1],
      color: '#ffffff', intensity: 6, flicker: i ? 0 : 0.35,
      enclosure: { min: [-2,-2,-2], max: [2,2,3] } }));
    const zero = createWorldLighting(warmRoot, undefined, { maxLights: 0 });
    for (const field of [pool, zero]) {
      field.setStage('night');
      field.rooms.setRooms([house, twin], 1);
      field.setLights({ interiorLights: [...active, { ...active[0], id: 'twin/bulb', position: [12,0,0] }] });
      for (const [x,z,n] of [[0,-1,2],[0,2,2],[12,0,1],[0,-1,2]]) {
        expCam.position.set(x,0,z); expCam.updateMatrixWorld();
        field.update(expCam, 1/60); field.update(expCam, 0);
        const expected = Math.log2((112 - 92*.45 - 20*.3) / (4*6*n));
        ok(Math.abs(field.rooms.ev - expected) < 1e-5, 'nominal EV ' + [field.rooms.ev,expected]);
      }
      field.rooms.setRooms([twin], 1); field.update(expCam, 0);
      ok(field.rooms.ev === 0, 'departed room metered');
      field.rooms.setRooms([], 1);
      ok(!field.rooms.texture, 'receiver retained');
    }
    zero.dispose();
    expCam.position.z = 5; expCam.fov = 46; expCam.updateProjectionMatrix();
    renderer.setRenderTarget(null); linear.dispose();
    pool.dispose();
    warmAtmo.dispose(); warmBox.geometry.dispose(); warmBox.material.dispose();
  }

  const tierResults: Record<string, {
    glErr: number; incompleteZeroShadow: boolean; incompleteLit: boolean;
    completedFullShadow: boolean; reassignedSlot: boolean; activeMapsAfterMove: number; leakedTextures: number;
    sunVisOk: boolean;
  }> = {};
  for (const [tier, spec] of Object.entries(LOOK_QUALITY_TIERS) as [LookQualityTier, (typeof LOOK_QUALITY_TIERS)[LookQualityTier]][]) {
    const baseTextures = renderer.info.memory.textures;
    const scene = new THREE.Scene(), root = new THREE.Group();
    scene.add(root);
    const camera = new THREE.PerspectiveCamera(46, 64 / 48, 0.25, 500);
    camera.position.set(0, 5, 20); camera.lookAt(0, 0, 0);
    const casters = [0, 1].map((i) => {
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(12, 12, 12), new THREE.MeshStandardMaterial());
      mesh.position.set(i * 2, 3, 20); mesh.castShadow = true; mesh.frustumCulled = false;
      root.add(mesh); return mesh;
    });
    const lighting = createWorldLighting(root, { ...arg.worldState, defaultStage: 'night' }, { quality: tier });
    const atmo = createAshfoxWorldAtmosphere(scene, renderer, { quality: tier });
    let incompleteZeroShadow = true, incompleteLit = true, completedFullShadow = true, reassignedSlot = true, activeMapsAfterMove = 0, sunVisOk = true;
    try {
      atmo.attach(root, camera); atmo.setEnabled(true); atmo.update(camera, 0.1);
      lighting.renderPointShadows(renderer, scene, camera); renderer.render(scene, camera);
      const slots = root.getObjectByName('ashfoxWorldLights')!.children.filter((obj): obj is THREE.PointLight => obj instanceof THREE.PointLight);
      const previouslyShadowed = slots.filter((l) => l.castShadow);
      if (spec.pointShadowFacesPerFrame > 0 && spec.pointShadowFacesPerFrame < 6) {
        incompleteZeroShadow = previouslyShadowed.every((l) => l.shadow.intensity === 0);
        incompleteLit = previouslyShadowed.every((l) => l.intensity > 0);
      }
      for (let frame = 1; frame <= 6; frame++) {
        atmo.update(camera, 1 / 60); lighting.renderPointShadows(renderer, scene, camera); renderer.render(scene, camera);
      }
      completedFullShadow = previouslyShadowed.every((l) => l.shadow.intensity === 1 && !l.shadow.needsUpdate);
      const priorPos = previouslyShadowed.map((l) => l.position.toArray());
      const priorMaps = previouslyShadowed.map((l) => l.shadow.map);
      camera.position.z = 25; camera.lookAt(0, 0, 0);
      for (let frame = 0; frame < 8; frame++) {
        atmo.update(camera, .15);
        lighting.renderPointShadows(renderer, scene, camera);
      }
      if (spec.shadowedPointLights > 0) {
        const moved = previouslyShadowed.some(
          (l, i) =>
            l.position.x !== priorPos[i]![0] ||
            l.position.y !== priorPos[i]![1] ||
            l.position.z !== priorPos[i]![2],
        );
        const keptMembershipAndMaps = previouslyShadowed.every(
          (l, i) => l.castShadow && l.visible && l.shadow.map === priorMaps[i],
        );
        reassignedSlot = moved && keptMembershipAndMaps;
      }
      lighting.renderPointShadows(renderer, scene, camera); renderer.render(scene, camera);
      activeMapsAfterMove = slots.filter((l) => l.shadow.map).length;
      if (tier !== 'mobile') {
        const sv = new SunVisibilityPass(tier);
        const depthTex = new THREE.DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1);
        depthTex.needsUpdate = true;
        await sv.prewarm(renderer, 64, 48);
        const programs = renderer.info.programs!.length;
        const shaftRt = sv.renderShafts(renderer, camera, depthTex, 64, 48);
        ok(renderer.info.programs!.length === programs, "first shaft draw linked after prewarm");
        const m = sv.getMetrics();
        sunVisOk = Boolean(shaftRt && m.shaftRenderCount > 0 && m.totalBytes > 0);
        depthTex.dispose();
        sv.dispose();
      }
    } finally {
      atmo.dispose(); lighting.dispose();
      for (const c of casters) { c.geometry.dispose(); c.material.dispose(); }
    }
    tierResults[tier] = {
      glErr: gl.getError(), incompleteZeroShadow, incompleteLit, completedFullShadow,
      reassignedSlot, activeMapsAfterMove, leakedTextures: renderer.info.memory.textures - baseTextures, sunVisOk,
    };
  }
  renderer.dispose();
  return tierResults;
}
`;

registerTest(
  (async () => {
    const results = await runBrowserModule<
      Record<
        LookQualityTier,
        {
          glErr: number;
          incompleteZeroShadow: boolean;
          incompleteLit: boolean;
          completedFullShadow: boolean;
          reassignedSlot: boolean;
          activeMapsAfterMove: number;
          leakedTextures: number;
          sunVisOk: boolean;
        }
      >
    >(BROWSER_CSM_TIERS, { worldState });
    for (const [tier, spec] of Object.entries(LOOK_QUALITY_TIERS) as [
      LookQualityTier,
      (typeof LOOK_QUALITY_TIERS)[LookQualityTier],
    ][]) {
      const r = results[tier];
      assert.deepEqual(
        [
          r.glErr,
          r.incompleteZeroShadow,
          r.incompleteLit,
          r.completedFullShadow,
          r.reassignedSlot,
          r.activeMapsAfterMove,
          r.leakedTextures,
          r.sunVisOk,
        ],
        [0, true, true, true, true, spec.shadowedPointLights, 0, true],
        tier,
      );
    }
    assert.throws(() => sv.validateSunVisibilityConfig({ tier: 'bogus' }));
    assert.throws(() =>
      sv.validateSunVisibilityConfig({ tier: 'high', solarAngularRadiusRad: NaN }),
    );
    assert.equal(sv.compileSunVisibilityIr(undefined, undefined, 'high').tierSpec.blockerTaps, 8);
    const near = (a: number, b: number, label: string) =>
      assert.ok(Math.abs(a - b) < 1e-5, `${label}: ${a} vs ${b}`);
    const V = sunVisVectors;
    for (const p of V.penumbra)
      near(
        sv.computeLinearPenumbraMeters(p.blockerM, p.receiverM, p.angularRadiusRad, p.maxM),
        p.expectedM,
        p.label,
      );
    for (const b of V.bias)
      near(sv.computeCascadeDepthBias(b.texelWidthM, b.depthSpanM), b.expected, b.label);
    for (const u of V.penumbraUv)
      near(
        sv.computeCascadePenumbraUv(
          u.penumbraM,
          u.orthoWidthM,
          u.texelSize,
          u.minTexels,
          u.maxTexels,
        ),
        u.expected,
        u.label,
      );
    for (const c of V.clouds) {
      const { pos: p3, sunDir: s3, wind: wd } = c;
      near(
        sv.computeCloudShadowTransmittance(
          p3 as [number, number, number],
          s3 as [number, number, number],
          c.altM,
          c.cover,
          c.density,
          c.storm,
          c.clockS,
          wd[0]!,
          wd[1]!,
          c.layers,
        ),
        c.expected,
        c.label,
      );
    }
    for (const s of V.shafts) {
      const ph = sv.computeHenyeyGreensteinPhase(s.cosTheta, s.g);
      const [ds, nt] = sv.computeShaftStep(s.sunVis, s.cloudTrans, ph, s.ext, s.stepM, s.viewTrans);
      near(ph, s.phase, s.label);
      near(ds, s.dScatter, s.label);
      near(nt, s.nextTrans, s.label);
    }
    for (const w of V.bilateral)
      near(sv.computeBilateralDepthWeight(w.centerM, w.sampleM, w.sigmaM), w.expected, w.label);
    const sdk = path.resolve(__dirname, '../../../../packages/library/sdk');
    const core = fs.readFileSync(
      path.join(sdk, 'shader-core/sunVisibility/sunVisibility.core.glsl'),
      'utf8',
    );
    for (const [d, rel] of [
      ['glsl', 'three/adapters/v185/shaders/sunVisibility/sunVisibility.glsl'],
    ] as const)
      assert.equal(
        fs.readFileSync(path.join(sdk, rel), 'utf8'),
        emitSunVisibilityShader(core, d),
        rel,
      );
    // Projected-error LOD selection, hysteresis and residency cap.
    {
      const errors = [0, 0.5, 1.0] as const;
      const box = { boundsMin: [-1, 0, -1] as const, boundsMax: [1, 2, 1] as const };
      const mkCam = (s: string): THREE.Camera => {
        const [k, a = '0', b = '1', d = '0.25', z = '1'] = s.split(':');
        const c =
          k === 'o'
            ? new THREE.OrthographicCamera(-+a, +a, +a, -+a, 0.25, 1000)
            : new THREE.PerspectiveCamera(+b, 16 / 9, +d, 1000);
        c.position.set(0, 1, k === 'o' ? 50 : +a);
        c.lookAt(0, 1, 0);
        c.zoom = k === 'o' ? +b : +z;
        c.updateProjectionMatrix();
        c.updateMatrixWorld(true);
        return c;
      };
      const sc = new THREE.Group();
      sc.scale.set(2, 1, 1);
      sc.rotation.y = Math.PI * 0.25;
      sc.updateMatrixWorld(true);
      const [h0, h1] = LOOK_QUALITY_TIERS.high.lodPixelErrors;
      const [d1, d2] = [(0.5 * LOD_REFERENCE_SCALE_PX) / h0, (1.0 * LOD_REFERENCE_SCALE_PX) / h1];
      assert.ok(d1 > 40 && d2 > 80 && LOOK_QUALITY_TIERS.ultra.lodPixelErrors[0] <= h0);
      const qm: Record<string, LookQualityTier> = { h: 'high', u: 'ultra', m: 'mobile' };
      const pick = selectLodTierByProjectedError;
      const rows = [
        `p:${1 + d1 * 1.03}:60=0:720:h>0 p:${1 + d1 * 1.12}:60=0:720:h>1 p:${1 + d1 * 0.96}:60=1:720:h>1 p:${1 + d1 * 0.88}:60=1:720:h>0`,
        `p:${1 + d2 * 1.03}:60=1:720:h>1 p:${1 + d2 * 1.12}:60=1:720:h>2 p:${1 + d2 * 0.96}:60=2:720:h>2 p:${1 + d2 * 0.88}:60=2:720:h>1`,
        `p:${1 + d1 * 1.2}:35=1:720:h>0 p:${1 + d1 * 1.2}:60:0.25:2=1:720:h>0 p:${1 + d1 * 1.2}:60=1:1440:h>0 o:120:1=0:720:h>2`,
        `o:120:4=2:720:h>0 o:45:2=0:720:7>0 o:55:2=0:720:7>1 p:${2 + d1 * 1.2}:60=1:720:h:s>0 p:0:60=2:720:h>0 p:1.5:60:1=2:720:h>0`,
        `p:${1 + d1 * 1.2}:60=0:720:h:101>0 p:${1 + d1 * 1.2}:60=1:720:u>0 p:46:60=0:720:m>1`,
      ].flatMap((s) => s.split(' '));
      for (const tok of rows) {
        const [[cs, rest], exp] = [tok.split('>')[0]!.split('='), +tok.split('>')[1]!];
        const [cur, h, q, fl] = rest!.split(':');
        const o = fl === 's' ? sc : null;
        const opt =
          q === '7'
            ? { viewportHeightPx: +h!, pixelErrors: [7.2, 7.2] }
            : {
                viewportHeightPx: +h!,
                quality: qm[q!]!,
                resident: fl === '101' ? [true, false, true] : undefined,
              };
        assert.equal(pick(errors, mkCam(cs!), box, o, +cur!, opt), exp, tok);
      }
    }
    console.log('csmstream: real WebGL2 multi-tier shadows & post verified');
  })(),
);
