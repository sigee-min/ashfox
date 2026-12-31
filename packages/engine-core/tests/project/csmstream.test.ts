import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { STOCK_QUALITY, type LookQualityTier } from '../../../../packages/library/sdk/spec/look';
import { emitSunVisibilityShader } from '../../../../packages/library/sdk/shader-core/sunVisibility/emit';
import { runBrowserModule } from '../support/chromeHarness';
import { registerTest } from '../support/pending';
import { baseAtmosphere } from '../../../sdk/tests/support/worldatmo';
import { CSM_PAGE, CSM_RENDERER, worldState } from '../../../sdk/tests/support/csm';

const BROWSER_CSM_TIERS = `
${CSM_PAGE}
export async function run(arg: { worldState: any }) {
  ${CSM_RENDERER}
  // Skip the dome draw while keeping sky.visible for the sun pass and the environment for reflections.
  const startSky = (sky: THREE.Mesh) => sky.layers.disableAll();
  {
    const warmScene = new THREE.Scene(), warmRoot = new THREE.Group();
    warmRoot.userData.worldMeta = arg;
    warmScene.add(warmRoot);
    const warmBox = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial());
    warmRoot.add(warmBox);
    let field;
    const pool = createWorldLighting(warmRoot, arg.worldState, { maxLights: 1, shadowLights: 1, environment: () => field });
    expCam.position.set(0, 0, 5); expCam.lookAt(0, 0, 0);
    const warmAtmo = createAshfoxWorldAtmosphere(warmScene, renderer, { quality: 'mobile', startSky });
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
    const red = (wall?: number, room?: string, live = false, id = 'bulb', z = 2) => {
      const lamp = { ...arg.worldState.nightLights[0], position: [0, 0, z], intensity: 80,
        enclosure: { min: [-2, -2, wall], max: [2, 2, 3] } };
      const source = room ? { ...lamp, id: 'house/' + id, room, shadow: true, flicker: 0 } : lamp;
      pool.setLights(wall === undefined ? {} : { interiorLights: [source] });
      if (live) warmAtmo.update(expCam, 0);
      else warmAtmo.updateStill(expCam);
      return sample();
    };
    warmAtmo.setStage(arg.worldState.timeStages[0]);
    const outside = red(1), inside = red(-1);
    ok(inside > outside, 'enclosed lamp leaked through wall: ' + [inside, outside]);
    const room = { id: 'hall', clear: [-32,-32,-32,32,32,48], occluders: [], emitters: [] };
    const window = { kind: 'window', revealSplit: 0.5, outward: [0,0,1], rect: [-16,-16,48,16,16,64], beyond: 'exterior',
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
    // The same jamb approaches outdoor light as the pane reaches the receiver.
    for (const sign of [-1,1]) {
      const clear = sign > 0 ? [-40,-16,8,-8,16,40] : [8,-16,8,40,16,40];
      const [street, near, deep] = [0.2,0.55,0.8].map(revealSplit => measure([
        { ...window, outward: [sign,0,0], rect: [-8,-16,8,8,16,40], revealSplit }
      ], [], false, { clear }));
      ok(Math.abs(near-street) < Math.abs(deep-street), 'jamb light ' + [sign,street,near,deep]);
    }
    const open = measure([window]);
    const half = measure([{ ...window, blockers: [[0,-16,48,16,16,64]], clearArea: 512 }]);
    ok(sealed === 0 && lit > 0 && open > half && half > 0, 'room light ' + [sealed,lit,open,half]);
    expCam.position.z = 2;
    const exposure = (sky, openings) => {
      field = { sky, block: sky, openness: sky, rain: 0, floor: 0, reset: true };
      measure(openings);
      return renderer.toneMappingExposure;
    };
    const through = exposure(0, [window]);
    ok(through === exposure(1, [window]) && through < exposure(0, []), 'portal exposure ' + through);
    field = undefined;
    expCam.position.z = 5;
    const rear = { ...window, outward: [0,0,-1], rect: [-16,-16,-48,16,16,-32] };
    warmBox.material.metalness = 1;
    const reflected = measure([window]), hidden = measure([rear]);
    ok(reflected > 0 && hidden === 0, 'window reflection ' + [reflected,hidden]);
    warmBox.material.metalness = 0;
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
    // A merged run can continue below the source, or in front of it into a second lamp.
    const bulb = 'light_0_0_2';
    const pair = [bulb,'light_0_0_1'].map((id,target) => ({ id, room: hall.id, members: [{ id, target }] }));
    const support = [0,-16,32,16,16,48], partition = [0,0,18,16,16,21];
    for (const [occluders, owned, visible, front = false, wall = false] of [
      [[support], true, true], [[support], false, false], [[support,partition], true, false],
      [[[0,0,16,16,16,48]], true, false], [[[0,0,16,16,16,48]], true, true, true],
      [[[-32,-32,32,32,32,48]], true, false, false, true],
    ]) {
      pool.rooms.setRooms([{ ...house, lights: pair, targets: pair.map(() => ({ exclude: owned ? [[0,0,0,6]] : [] })),
        interior: { origin: [-.5,-.5,-.5], rooms: [
          { ...hall, clear: [-32,-32,wall ? 32 : -32,32,32,64], occluders },
          ...(wall ? [{ ...hall, id: 'next', clear: [-32,-32,-32,32,32,32], emitters: [] }] : [])] } }], 1);
      const energy = red(wall ? 1.5 : -2, 'hall', false, front ? pair[1].id : bulb, front ? 1 : 2);
      ok((energy > red()) === visible, 'fixture shadow ' + JSON.stringify([occluders, owned, energy]));
    }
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
  for (const [tier, spec] of Object.entries(STOCK_QUALITY) as [LookQualityTier, (typeof STOCK_QUALITY)[LookQualityTier]][]) {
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
    // Only the sun-caster row needs cascades. The point-shadow pool owns its own tier.
    const atmo = tier === 'balanced' ? createAshfoxWorldAtmosphere(scene, renderer, { quality: tier, startSky }) : undefined;
    const update = (dt: number) => atmo ? atmo.update(camera, dt) : lighting.update(camera, dt);
    let incompleteZeroShadow = true, incompleteLit = true, completedFullShadow = true, reassignedSlot = true, activeMapsAfterMove = 0, sunVisOk = true;
    try {
      if (atmo) { atmo.attach(root, camera); atmo.setEnabled(true); }
      else lighting.attachPointShadows(scene);
      update(0.1);
      lighting.renderPointShadows(renderer, scene, camera); renderer.render(scene, camera);
      const slots = root.getObjectByName('ashfoxWorldLights')!.children.filter((obj): obj is THREE.PointLight => obj instanceof THREE.PointLight);
      const previouslyShadowed = slots.filter((l) => l.castShadow);
      if (spec.pointShadowFacesPerFrame > 0 && spec.pointShadowFacesPerFrame < 6) {
        incompleteZeroShadow = previouslyShadowed.every((l) => l.shadow.intensity === 0);
        incompleteLit = previouslyShadowed.every((l) => l.intensity > 0);
      }
      for (let frame = 1; frame <= 6; frame++) {
        update(1 / 60); lighting.renderPointShadows(renderer, scene, camera); renderer.render(scene, camera);
      }
      completedFullShadow = previouslyShadowed.every((l) => l.shadow.intensity === 1 && !l.shadow.needsUpdate);
      if (tier === 'balanced') {
        const draws = [0, 0];
        casters.forEach((mesh, i) => mesh.onBeforeShadow = (_r, _s, _v, light) => {
          if (light instanceof THREE.OrthographicCamera) draws[i]++;
        });
        for (const [x, fixed, moving] of [[2,1,1], [3,2,2], [4,1,2], [5,1,2]]) {
          casters[1].position.x = x;
          draws.fill(0);
          update(1/60); renderer.render(scene, camera);
          ok(draws[0] === fixed && draws[1] === moving, 'sun caster draws ' + [x,...draws]);
        }
      }
      const priorPos = previouslyShadowed.map((l) => l.position.toArray());
      const priorMaps = previouslyShadowed.map((l) => l.shadow.map);
      camera.position.z = 25; camera.lookAt(0, 0, 0);
      for (let frame = 0; frame < 8; frame++) {
        update(.15);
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
      atmo?.dispose(); lighting.dispose();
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
    >(BROWSER_CSM_TIERS, { worldState, atmosphere: baseAtmosphere() });
    for (const [tier, spec] of Object.entries(STOCK_QUALITY) as [
      LookQualityTier,
      (typeof STOCK_QUALITY)[LookQualityTier],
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
    console.log('csmstream: real WebGL2 multi-tier shadows & post verified');
  })(),
);
