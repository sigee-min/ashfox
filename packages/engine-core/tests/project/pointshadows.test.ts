import assert from 'node:assert/strict';
import path from 'node:path';
import { POINT_SHADOW_FADE_FRAMES } from '../../../../packages/library/sdk/spec/pointShadows';
import { runBrowserModule, THREE_TEST_PRELUDE } from '../support/chromeHarness';
import { registerTest } from '../support/pending';

// Real Chrome WebGL2 execution: real hardware/SwiftShader depth-blit static/dynamic cubemap
//    composition parity, explicit dynamic promotion, multi-material group invalidation,
//    scheduled lamp activation fade, and error state restoration.
const BROWSER_POINT_SHADOWS = `
import * as THREE from 'three';
import '../../../../packages/library/sdk/three/adapters/v185';
import { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look';
import { POINT_SHADOW_FADE_FRAMES } from '../../../../packages/library/sdk/spec/pointShadows';
import { resolveImpact } from '../../../../packages/library/sdk/spec/impact';
import { createWorldLighting } from '../../../../packages/library/sdk/three/core/worldLights';
import { createWorldPointShadows } from '../../../../packages/library/sdk/three/core/worldPointShadows';
import { markPointCasterDynamic } from '../../../../packages/library/sdk/three/core/shadowCasters';
import { createPointShadowRenderer } from '../../../../packages/library/sdk/three/adapters/v185/pointShadowFace';
import { SunVisibilityPass } from '../../../../packages/library/sdk/three/core/sunVisibility';

const SIZE = 48;

function renderRgba(renderer: THREE.WebGLRenderer, scene: THREE.Scene, cam: THREE.Camera): Uint8Array {
  renderer.setRenderTarget(null);
  renderer.render(scene, cam);
  const px = new Uint8Array(SIZE * SIZE * 4);
  const gl = renderer.getContext();
  gl.readPixels(0, 0, SIZE, SIZE, gl.RGBA, gl.UNSIGNED_BYTE, px);
  return px;
}

function maxPixelDiff(a: Uint8Array, b: Uint8Array): number {
  let max = 0;
  for (let i = 0; i < a.length; i += 4) {
    max = Math.max(max, Math.abs(a[i]! - b[i]!), Math.abs(a[i + 1]! - b[i + 1]!), Math.abs(a[i + 2]! - b[i + 2]!));
  }
  return max;
}

function meanLuma(px: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < px.length; i += 4) sum += 0.2126 * px[i]! + 0.7152 * px[i + 1]! + 0.0722 * px[i + 2]!;
  return sum / (px.length / 4);
}

${THREE_TEST_PRELUDE}
export async function run() {
  const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
  renderer.setSize(SIZE, SIZE);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.BasicShadowMap;
  renderer.toneMapping = THREE.NoToneMapping;
  failOnShaderError(renderer);
  const gl = renderer.getContext();
  const baseTextures = renderer.info.memory.textures;

  const makeWallAndLamp = () => {
    const wall = new THREE.Mesh(
      new THREE.PlaneGeometry(16, 16),
      new THREE.MeshLambertMaterial({ color: 0xffffff }),
    );
    wall.position.set(9.0, 0, 0);
    wall.rotation.y = -Math.PI / 2;
    wall.receiveShadow = true;
    const lamp = new THREE.PointLight(0xffffff, 120, 20, 1.5);
    lamp.castShadow = true;
    lamp.shadow.mapSize.set(128, 128);
    return { wall, lamp };
  };
  const warmUpShadow = (s: THREE.Scene, lamp: THREE.PointLight, cam: THREE.PerspectiveCamera) => {
    const ctrl = createWorldPointShadows(6);
    ctrl.attach(s);
    ctrl.select(lamp, true);
    for (let f = 0; f <= POINT_SHADOW_FADE_FRAMES + 1; f++) {
      ctrl.advance();
      renderRgba(renderer, s, cam);
    }
    return ctrl;
  };

  // A. Static + dynamic depth-blit composition produces identical rendered shadows to a fresh full bake.
  const parityDiffs: number[] = [];
  let shadowDarkensWall = false;
  {
    const cam = new THREE.PerspectiveCamera(75, 1, 0.1, 40);
    cam.position.set(6.0, 0, 0);
    cam.lookAt(9.0, 0, 0);

    const buildScene = () => {
      const s = new THREE.Scene();
      const { wall, lamp } = makeWallAndLamp();
      const wallNear = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.6, 0.6), new THREE.MeshLambertMaterial());
      wallNear.position.set(3.5, 0, -0.6);
      wallNear.castShadow = true;
      const wallFar = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.8, 0.8), new THREE.MeshLambertMaterial());
      wallFar.position.set(5.2, 0, 0.7);
      wallFar.castShadow = true;
      const mover = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.5, 0.5), new THREE.MeshLambertMaterial());
      mover.position.set(2.5, 0, 0);
      mover.castShadow = true;
      s.add(wall, lamp, wallNear, wallFar, mover);
      return { s, wall, lamp, wallNear, wallFar, mover };
    };

    const split = buildScene();
    markPointCasterDynamic(split.mover);
    // Warm up fade to full shadow intensity.
    const ctrl = warmUpShadow(split.s, split.lamp, cam);

    const ref = buildScene();
    for (const [x, y, z] of [
      [2.5, 0, 0],
      [4.5, 0, -0.5],
      [-4.0, 0, 0],
    ] as const) {
      split.mover.position.set(x, y, z);
      ref.mover.position.set(x, y, z);
      split.s.updateMatrixWorld(true);
      ref.s.updateMatrixWorld(true);
      ctrl.advance();
      const splitPx = renderRgba(renderer, split.s, cam);
      const refCtrl = warmUpShadow(ref.s, ref.lamp, cam);
      const refPx = renderRgba(renderer, ref.s, cam);
      parityDiffs.push(maxPixelDiff(splitPx, refPx));
      if (x === 2.5) {
        // Unshadowed bright pixel vs shadowed center pixel.
        const minLuma = Math.min(...Array.from({ length: SIZE * SIZE }, (_, i) => splitPx[i * 4]!));
        const maxLuma = Math.max(...Array.from({ length: SIZE * SIZE }, (_, i) => splitPx[i * 4]!));
        shadowDarkensWall = maxLuma - minLuma > 40;
      }
      refCtrl.dispose();
    }
    ctrl.dispose();
    for (const g of [split, ref]) {
      g.lamp.dispose();
      for (const m of [g.wall, g.wallNear, g.wallFar, g.mover]) { m.geometry.dispose(); m.material.dispose(); }
    }
  }

  // B. Explicit markPointCasterDynamic erases static footprint + multi-material invalidation + light move + all-face activation.
  let promotionClearedShadow = false;
  let groupHideBrightened = false;
  let groupRestoreMatched = false;
  let movedLightMatched = false;
  let nonZeroFaceShadowed = false;
  {
    const cam = new THREE.PerspectiveCamera(75, 1, 0.1, 40);
    cam.position.set(5.0, 0, 0);
    cam.lookAt(9.0, 0, 0);
    const scene = new THREE.Scene();
    const { wall, lamp } = makeWallAndLamp();
    const caster = new THREE.Mesh(new THREE.BoxGeometry(0.6, 0.8, 0.8), new THREE.MeshLambertMaterial());
    caster.position.set(3.0, 0, 0);
    caster.castShadow = true;
    scene.add(wall, lamp, caster);

    const ctrl = warmUpShadow(scene, lamp, cam);
    const shadowedLuma = meanLuma(renderRgba(renderer, scene, cam));
    // Promote static caster explicitly to dynamic, then move it out of +X face.
    markPointCasterDynamic(caster);
    ctrl.advance();
    renderRgba(renderer, scene, cam);
    caster.position.set(-4.0, 0, 0);
    ctrl.advance();
    const unshadowedLuma = meanLuma(renderRgba(renderer, scene, cam));
    promotionClearedShadow = unshadowedLuma > shadowedLuma + 15;
    scene.remove(caster);

    // Multi-material group visibility toggle & restore invalidates static face.
    const multiGeo = new THREE.BoxGeometry(0.8, 1.0, 1.0);
    for (let i = 0; i < multiGeo.groups.length; i++) multiGeo.groups[i]!.materialIndex = i < 3 ? 0 : 1;
    const matA = new THREE.MeshLambertMaterial();
    const matB = new THREE.MeshLambertMaterial();
    const multi = new THREE.Mesh(multiGeo, [matA, matB]);
    multi.position.set(3.2, 0, 0);
    multi.castShadow = true;
    scene.add(multi);
    ctrl.advance();
    const bothPx = renderRgba(renderer, scene, cam);
    matA.visible = false;
    matB.visible = false;
    ctrl.advance();
    const hiddenPx = renderRgba(renderer, scene, cam);
    groupHideBrightened = meanLuma(hiddenPx) > meanLuma(bothPx) + 15;
    matA.visible = true;
    matB.visible = true;
    ctrl.advance();
    const restoredPx = renderRgba(renderer, scene, cam);
    groupRestoreMatched = maxPixelDiff(bothPx, restoredPx) <= 1;
    // Two identical frames followed by moving the lamp must invalidate the cube (LightShapeBuffer aliasing).
    scene.remove(multi);
    scene.add(caster);
    caster.position.set(3.0, 0, 0);
    lamp.position.set(0, 0, 0);
    for (let f = 0; f < 2; f++) { ctrl.advance(); renderRgba(renderer, scene, cam); }
    lamp.position.set(0, 0, 1.5);
    for (let f = 0; f <= POINT_SHADOW_FADE_FRAMES + 1; f++) { ctrl.advance(); renderRgba(renderer, scene, cam); }
    const movedPx = renderRgba(renderer, scene, cam);
    const movedRefCtrl = warmUpShadow(scene, lamp, cam);
    movedLightMatched = maxPixelDiff(movedPx, renderRgba(renderer, scene, cam)) <= 2;
    movedRefCtrl.dispose();
    // Non-zero cube face (-Z, face 5) must receive casters on the initial 6-face batch (MapIterator exhaustion).
    const zScene = new THREE.Scene();
    const zWall = new THREE.Mesh(new THREE.PlaneGeometry(16, 16), new THREE.MeshLambertMaterial({ color: 0xffffff }));
    zWall.position.set(0, 0, -6); zWall.receiveShadow = true;
    const zCaster = new THREE.Mesh(new THREE.BoxGeometry(0.8, 0.8, 0.8), new THREE.MeshLambertMaterial());
    zCaster.position.set(0, 0, -2); zCaster.castShadow = true;
    const zLamp = new THREE.PointLight(0xffffff, 120, 20, 1.5);
    zLamp.castShadow = true; zLamp.shadow.mapSize.set(128, 128);
    zScene.add(zWall, zCaster, zLamp);
    const zCam = new THREE.PerspectiveCamera(75, 1, 0.1, 40);
    zCam.position.set(2.5, 0, -3.5); zCam.lookAt(0, 0, -6);
    const zCtrl = warmUpShadow(zScene, zLamp, zCam);
    const zPx = renderRgba(renderer, zScene, zCam);
    const zVals = Array.from({ length: SIZE * SIZE }, (_, i) => zPx[i * 4]!);
    nonZeroFaceShadowed = Math.max(...zVals) - Math.min(...zVals) > 40;
    zCtrl.dispose(); zLamp.dispose();
    zWall.geometry.dispose(); zWall.material.dispose();
    zCaster.geometry.dispose(); zCaster.material.dispose();

    ctrl.dispose();
    wall.geometry.dispose(); wall.material.dispose();
    caster.geometry.dispose(); caster.material.dispose();
    multiGeo.dispose(); matA.dispose(); matB.dispose();
    lamp.dispose();
  }

  // C. Scheduled lamp intensity stays constant while shadows fade in over 7 frames on real WebGL2.
  let scheduledFadeExact = true;
  let scheduledLampUnchanged = true;
  let pooledReassignZeroAlloc = true;
  let fixedMembership = true;
  {
    const scene = new THREE.Scene();
    const root = new THREE.Group();
    scene.add(root);
    const cam = new THREE.PerspectiveCamera(46, 1, 0.25, 100);
    cam.position.set(0, 2, 0);
    cam.lookAt(0, 2, 10);
    cam.updateMatrixWorld();
    const lighting = createWorldLighting(
      root,
      {
        defaultStage: 'night',
        timeStages: [],
        weatherPresets: [],
        nightLights: [
          { id: 'lamp_a', sourceKind: 'poi', appearance:{id:'street_lamp',weight:4,halo:true}, position: [-3, 3, 8], color: '#ffc27a', radius: 12, intensity: 45, shadow: true, flicker: 0 },
          { id: 'lamp_b', sourceKind: 'poi', appearance:{id:'street_lamp',weight:4,halo:true}, position: [3, 3, 12], color: '#ffc27a', radius: 12, intensity: 45, shadow: true, flicker: 0 },
          { id: 'lamp_c', sourceKind: 'poi', appearance:{id:'street_lamp',weight:4,halo:true}, position: [0, 3, 40], color: '#ffc27a', radius: 12, intensity: 45, shadow: true, flicker: 0 },
        ],
      },
      { quality: 'high' },
    );
    lighting.attachPointShadows(scene);
    const expected: readonly (readonly [number, number])[] = [
      [0, 0], [0.25, 0], [0.5, 0], [0.75, 0.25], [1, 0.5], [1, 0.75], [1, 1],
    ];
    let scheduledIntensity = 0;
    const allSlots = root
      .getObjectByName('ashfoxWorldLights')!
      .children.filter((c): c is THREE.PointLight => c instanceof THREE.PointLight);
    const initialCast = allSlots.map((l) => l.castShadow);
    const initialVis = allSlots.map((l) => l.visible);
    for (let f = 0; f < expected.length; f++) {
      lighting.update(cam, f === 0 ? 0.1 : 1 / 60);
      const lamps = allSlots.filter((c) => c.castShadow);
      if (f === 0) scheduledIntensity = lamps[0]!.intensity;
      renderer.render(scene, cam);
      if (!lamps.every((l) => Math.abs(l.intensity - scheduledIntensity) < 1e-6 && scheduledIntensity > 0)) {
        scheduledLampUnchanged = false;
      }
      if (lamps[0]!.shadow.intensity !== expected[f]![0] || lamps[1]!.shadow.intensity !== expected[f]![1]) {
        scheduledFadeExact = false;
      }
    }
    // Move far enough to reassign shadow slots and confirm zero FBO/tex allocations & fixed membership.
    const origCreateFbo = gl.createFramebuffer.bind(gl);
    const origTexImage = gl.texImage2D.bind(gl);
    let fboCount = 0;
    let texCount = 0;
    gl.createFramebuffer = () => { fboCount++; return origCreateFbo(); };
    gl.texImage2D = (...a: any[]) => { texCount++; return (origTexImage as any)(...a); };
    try {
      const priorMaps = allSlots.map((l) => l.shadow.map);
      cam.position.set(0, 2, 34);
      cam.lookAt(0, 2, 42);
      cam.updateMatrixWorld();
      lighting.update(cam, 1 / 60);
      renderer.render(scene, cam);
      pooledReassignZeroAlloc =
        fboCount === 0 && texCount === 0 && allSlots.every((l, i) => l.shadow.map === priorMaps[i]);
      fixedMembership = allSlots.every(
        (l, i) => l.castShadow === initialCast[i] && l.visible === initialVis[i] && l.visible === true,
      );
    } finally {
      gl.createFramebuffer = origCreateFbo;
      gl.texImage2D = origTexImage;
    }
    lighting.dispose();
  }

  // C2. Unshadowed lights stay visible in idle shadow slots without stale shadow or realloc (#3043).
  let unshadowedSlotOk = false;
  {
    const mk = (lights: any[], maxLights: number, shadowLights: number) => {
      const s = new THREE.Scene(), r = new THREE.Group(); s.add(r);
      const l = createWorldLighting(r, { defaultStage: 'night', timeStages: [], weatherPresets: [], nightLights: lights }, { quality: 'high', reserve: true, maxLights, shadowLights });
      l.attachPointShadows(s);
      return { s, l, slots: r.getObjectByName('ashfoxWorldLights')!.children.filter((c): c is THREE.PointLight => c instanceof THREE.PointLight) };
    };
    const cam = new THREE.PerspectiveCamera(46, 1, 0.25, 100);
    const lookAtZ = (z: number) => { cam.position.set(0, 2, z); cam.lookAt(0, 2, z + 10); cam.updateMatrixWorld(); };
    const lamp = (id: string, z: number, shadow: boolean) => ({ id, sourceKind: 'poi', appearance:{id:'street_lamp',weight:4,halo:true}, position: [0, 3, z], color: '#ffc27a', radius: 12, intensity: 45, shadow, flicker: 0 });
    // Two white lamps each below one code at unit exposure exceed it together.
    const pair = mk(Array.from({length:20}, (_,i) => ({
      ...lamp(String(i), i < 2 ? Math.sqrt(3) : 30 + i, false),
      color: '#ffffff', radius: 8, intensity: i < 2 ? .01 : 5,
    })), 16, 0);
    lookAtZ(0); pair.l.update(cam, 0);
    const kept = pair.slots.reduce((sum, p) => {
      const d2 = p.position.distanceToSquared(cam.position);
      return sum + (d2 < p.distance ** 2 ? p.intensity / d2 : 0);
    }, 0);
    if (!(Math.abs(.005 - kept) < 1 / 255)) throw Error('Aggregate lamp error: ' + kept);
    pair.l.dispose();
    const burst = mk([lamp('steady', 8, true)], 16, 1);
    lookAtZ(0); burst.l.update(cam, 0);
    const wall = new THREE.Box3(new THREE.Vector3(-2,0,-1), new THREE.Vector3(2,4,0));
    const flash = { color: [1,.4,.1], lumens: 100, ticks: 2 };
    const band = { speed: 1, sounds: null, effect: null, shake: null, hitstopTicks: 0, flash };
    const fire = (occurrence: number) => {
      const hit = resolveImpact({ instance:'a', generation:1, eventId:'contact', occurrence,
        tick:0, seed:1, deadline:0, point:[0,2,0], normal:[0,0,1], attachment:'world',
        weapon:'s',surface:'w', speed:1, intensity:occurrence/20 },
        [{weapon:'s',surface:'w',bands:[band]}],()=>true);
      burst.l.impacts.play(hit, 20, [wall]); return hit.event.key;
    };
    const owner = burst.slots[0]!, steady = owner.intensity;
    for (let i=1;i<20;i++) fire(i);
    const key=fire(20);
    for (const [dt,power] of [[.25,195],[0,195],[.05,23.75],[.05,0]]) {
      burst.l.update(cam,dt);
      const live=burst.slots.filter(p=>!p.castShadow && p.intensity>0);
      if (Math.abs(live.reduce((v,p)=>v+p.power,0)-power)>1e-5 || owner.intensity!==steady ||
        live.some(p=>p.distance!==1.25)) throw Error('impact timing, rank or occlusion');
      if (dt===0) burst.l.impacts.cancel(key);
    }
    burst.l.dispose();
    const c = mk([lamp('near', 8, false), lamp('far', 1000, true)], 1, 1);
    lookAtZ(0); for (let f = 0; f < 60; f++) c.l.update(cam, 1 / 60); renderer.render(c.s, cam);
    const s0 = c.slots[0]!, m0 = s0.shadow.map, ok0 = c.slots.length === 1 && s0.visible && s0.castShadow && s0.shadow.intensity === 0 && Math.abs(s0.intensity - 45) < 1e-4;
    lookAtZ(992); for (let f = 0; f <= POINT_SHADOW_FADE_FRAMES + 1; f++) { c.l.update(cam, 1 / 60); renderer.render(c.s, cam); }
    const swap = mk([lamp('a', 8, true), lamp('b', 28, true)], 2, 1);
    lookAtZ(0);
    for (let f = 0; f <= POINT_SHADOW_FADE_FRAMES + 1; f++) { swap.l.update(cam, f === 0 ? 0.1 : 1 / 60); renderer.render(swap.s, cam); }
    const [p0, p1] = swap.slots as [THREE.PointLight, THREE.PointLight], pm0 = p0.shadow.map, pm1 = p1.shadow.map;
    const orig = [gl.createFramebuffer.bind(gl), gl.texImage2D.bind(gl), gl.compileShader.bind(gl), gl.linkProgram.bind(gl)] as const;
    let churn = 0, ok1 = false;
    gl.createFramebuffer = () => (churn++, orig[0]()); gl.texImage2D = (...a: any[]) => (churn++, (orig[1] as any)(...a));
    gl.compileShader = (s: any) => (churn++, orig[2](s)); gl.linkProgram = (p: any) => (churn++, orig[3](p));
    try {
      const farOk = s0.position.z === 1000 && s0.shadow.intensity === 1;
      lookAtZ(0); c.l.update(cam, 1 / 60); renderer.render(c.s, cam);
      const act: THREE.PointLight[] = []; c.l.forEachPointLight((l) => act.push(l));
      let swOk = true;
      const frame = (z: number, owner: number, strength: number, dt = .15) => {
        lookAtZ(z); swap.l.update(cam, dt); renderer.render(swap.s, cam);
        const zs: number[] = []; swap.l.forEachPointLight((l) => zs.push(l.position.z));
        swOk &&= p0.castShadow && !p1.castShadow && p0.position.z === owner && p1.position.z === 36 - owner &&
          p0.shadow.intensity === strength && p1.shadow.intensity === 0 && p0.shadow.map === pm0 && p1.shadow.map === pm1 &&
          swap.slots.every(l => Math.abs(l.intensity - 45) < 1e-4) && zs.length === 2 && new Set(zs).size === 2;
      };
      for (const z of [24, 0, 24, 0, 18.5, 18.5, 18.5, 18.5, 18.5]) frame(z, 8, 1);
      for (const strength of [1, 1, 1, .75, .5]) frame(24, 8, strength);
      frame(0, 8, .625, .075); frame(0, 8, .75, .075); frame(0, 8, 1);
      for (const [z, from, to] of [[24, 8, 28], [0, 28, 8]] as const) {
        for (const strength of [1, 1, 1]) frame(z, from, strength);
        for (let i = 1; i <= 8; i++) frame(z, from, 1 - i / 8, .075);
        // High submits three faces per frame. Wait for all six faces of the new source.
        frame(z, to, 0);
        for (let i = 1; i <= 8; i++) frame(z, to, i / 8, .075);
      }
      for (const strength of [1, 1, 1, .75]) frame(24, 8, strength);
      swap.l.setLights({ defaultStage: 'night', timeStages: [], weatherPresets: [], nightLights: [lamp('b', 28, true)] });
      swap.l.update(cam, 1 / 60); renderer.render(swap.s, cam);
      swOk &&= p0.position.z === 28 && p0.shadow.intensity === 0 && p1.intensity === 0;
      ok1 = ok0 && farOk && swOk && act.length === 1 && act[0] === s0 && s0.position.z === 8 && s0.visible && s0.castShadow && s0.shadow.intensity === 0 && s0.shadow.map === m0 && churn === 0;
    } finally { [gl.createFramebuffer, gl.texImage2D, gl.compileShader, gl.linkProgram] = orig; c.l.dispose(); swap.l.dispose(); }
    const z0 = mk([lamp('near', 8, false), lamp('far', 1000, true)], 1, 0), mix = mk([lamp('near', 8, false), lamp('mid', 10, true)], 2, 1);
    lookAtZ(0); z0.l.update(cam, 1 / 60); renderer.render(z0.s, cam); mix.l.update(cam, 1 / 60); renderer.render(mix.s, cam);
    const zIds: number[] = []; mix.l.forEachPointLight((l) => zIds.push(l.position.z));
    unshadowedSlotOk = ok1 && !z0.slots[0]!.castShadow && z0.slots[0]!.shadow.intensity === 0 && Math.abs(z0.slots[0]!.intensity - 45) < 1e-4 && zIds.length === 2 && new Set(zIds).size === 2 && mix.slots[0]!.castShadow && mix.slots[0]!.position.z === 10 && !mix.slots[1]!.castShadow && mix.slots[1]!.position.z === 8;
    z0.l.dispose(); mix.l.dispose();
  }

  // D. Face renderer restores real WebGLRenderer state on draw error.
  let errorRestored = false;
  {
    const scene = new THREE.Scene();
    const faces = createPointShadowRenderer();
    const lamp = new THREE.PointLight(0xffffff, 10, 10);
    const cam = new THREE.PerspectiveCamera();
    const target = new THREE.WebGLCubeRenderTarget(32);
    const mat = new THREE.MeshStandardMaterial();
    const caster = new THREE.Mesh(new THREE.BoxGeometry(), mat);
    scene.add(caster);
    const herd = new THREE.InstancedMesh(caster.geometry, mat, 1), count = () => renderer.info.programs!.length; herd.customDistanceMaterial = Object.assign(new THREE.MeshDistanceMaterial(), { customProgramCacheKey: () => 'warm' });
    faces.prepareCube(renderer, lamp); const cold = count(); faces.compileCasters(renderer, lamp, [herd], cam); const warmed = count(); faces.renderDynamicFace(renderer, lamp, 0, [herd], cam);
    const facesWarm = warmed > cold && count() === warmed && herd.material === mat; // Warming leaves the face pass nothing to compile.
    renderer.setRenderTarget(target, 4, 1);
    renderer.shadowMap.autoUpdate = true;
    renderer.shadowMap.needsUpdate = true;
    const origRender = renderer.render.bind(renderer);
    let sawSuppressed = true;
    renderer.render = () => {
      if (renderer.shadowMap.autoUpdate !== false || renderer.shadowMap.needsUpdate !== false) sawSuppressed = false;
      throw new Error('face draw failed');
    };
    try {
      faces.prepareCube(renderer, lamp);
      let threwStatic = false;
      let threwDyn = false;
      try { faces.renderStaticFace(renderer, lamp, 2, [caster], cam); } catch { threwStatic = true; }
      try { faces.renderDynamicFace(renderer, lamp, 2, [caster], cam, false); } catch { threwDyn = true; }
      errorRestored =
        facesWarm && threwStatic &&
        threwDyn &&
        sawSuppressed &&
        renderer.getRenderTarget() === target &&
        renderer.getActiveCubeFace() === 4 &&
        renderer.getActiveMipmapLevel() === 1 &&
        renderer.autoClear === true &&
        renderer.shadowMap.autoUpdate === true &&
        renderer.shadowMap.needsUpdate === true &&
        caster.material === mat &&
        caster.parent === scene;
    } finally {
      renderer.render = origRender;
      renderer.setRenderTarget(null);
      faces.releaseCube(lamp);
      faces.dispose();
      lamp.dispose();
      target.dispose();
      caster.geometry.dispose();
      mat.dispose();
    }
  }

  // E. Sun depth blits copy full dirty atlas tiles and scene depth under a caller scissor (#3151).
  let sunScissorOk = false;
  let sunScissorDiag = '';
  {
    const mkRt = (w: number, h: number) =>
      new THREE.WebGLRenderTarget(w, h, { depthBuffer: true, depthTexture: new THREE.DepthTexture(w, h, THREE.UnsignedIntType) });
    const m0 = mkRt(128, 128), m1 = mkRt(128, 128), sc = mkRt(16, 16), pxRt = new THREE.WebGLRenderTarget(1, 1);
    const fillD = (rt: THREE.WebGLRenderTarget, d: number) => { renderer.setRenderTarget(rt); gl.clearBufferfv(gl.DEPTH, 0, [d]); };
    const sampleMat = new THREE.ShaderMaterial({
      uniforms: { t: { value: null }, uv0: { value: new THREE.Vector2() } },
      vertexShader: 'void main(){gl_Position=vec4(position,1.0);}',
      fragmentShader: 'uniform sampler2D t;uniform vec2 uv0;void main(){float d=texture2D(t,uv0).r;gl_FragColor=vec4(d,d,d,1.0);}',
    });
    const sampleScene = new THREE.Scene(), sampleCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    const sampleQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), sampleMat);
    sampleScene.add(sampleQuad);
    const px = new Uint8Array(4);
    const readD = (tex: THREE.Texture | null, u: number, v: number) => {
      sampleMat.uniforms.t!.value = tex; sampleMat.uniforms.uv0!.value.set(u, v);
      renderer.setRenderTarget(pxRt); renderer.setScissorTest(false); renderer.render(sampleScene, sampleCam);
      renderer.readRenderTargetPixels(pxRt, 0, 0, 1, 1, px); return px[0]!;
    };
    const ortho = new THREE.OrthographicCamera(-10, 10, 10, -10, 0.5, 50);
    const csm = {
      lights: [{ shadow: { map: m0, camera: ortho, matrix: new THREE.Matrix4() } }, { shadow: { map: m1, camera: ortho, matrix: new THREE.Matrix4() } }],
      shadowMapSize: 128, breaks: [0.5, 1], maxFar: 100,
    } as unknown as Parameters<SunVisibilityPass['syncCascadeDepth']>[1];
    const mkPass = () => {
      const p = new SunVisibilityPass('high'), g = new THREE.Group(), s = new THREE.Scene();
      p.attachToGroup(g); s.add(g);
      p.updateFromAtmosphere(csm, new THREE.Vector3(0, 1, 0), new THREE.Color(1, 1, 1), 1, { altitudeM: 100, coverage: 0, density: 0, storm: 0, clockS: 0, windScaleX: 1, windScaleZ: 1, cloudLayers: 1 }, renderer);
      return { p, s, mesh: g.getObjectByName('ashfoxSunShaftsComposite') as THREE.Mesh };
    };
    const a = mkPass(), b = mkPass(), persp = new THREE.PerspectiveCamera(45, 1, 0.25, 100);
    const runScene = (x: { s: THREE.Scene; mesh: THREE.Mesh }) => x.mesh.onBeforeRender(renderer, x.s, persp, x.mesh.geometry, x.mesh.material as THREE.Material, null as unknown as THREE.Group);
    const snap = (on: boolean, box: readonly number[], read: WebGLFramebuffer | null, draw: WebGLFramebuffer | null) =>
      gl.isEnabled(gl.SCISSOR_TEST) === on && box.every((v, i) => gl.getParameter(gl.SCISSOR_BOX)[i] === v) &&
      gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) === read && gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) === draw && renderer.getRenderTarget() === sc;
    const prevAuto = renderer.autoClear;
    renderer.autoClear = false;
    try {
      fillD(m0, 0.2); fillD(m1, 0.7); fillD(sc, 0.7);
      for (const x of [a, b]) { renderer.setScissorTest(false); x.p.syncCascadeDepth(renderer, csm); renderer.setRenderTarget(sc); runScene(x); }
      fillD(m0, 0.9); fillD(m1, 0.3); fillD(sc, 0.3);
      renderer.setScissorTest(false); a.p.syncCascadeDepth(renderer, csm); renderer.setRenderTarget(sc); runScene(a);
      const ctrlT0 = readD(a.p.uniforms.uAshfoxSunDepthAtlas.value, 0.25, 0.5);
      const ctrlT1 = readD(a.p.uniforms.uAshfoxSunDepthAtlas.value, 0.75, 0.5);
      const ctrlSc = readD((a.mesh.material as THREE.ShaderMaterial).uniforms.uDepthTex!.value, 0.75, 0.75);
      sc.scissorTest = true; sc.scissor.set(0, 0, 2, 2); renderer.setRenderTarget(sc);
      const prevRead = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
      const prevDraw = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
      b.p.syncCascadeDepth(renderer, csm);
      const afterC = snap(true, [0, 0, 2, 2], prevRead, prevDraw);
      runScene(b);
      const afterS = snap(true, [0, 0, 2, 2], prevRead, prevDraw);
      renderer.setScissorTest(false); const cacheOk = !gl.isEnabled(gl.SCISSOR_TEST);
      const testT0 = readD(b.p.uniforms.uAshfoxSunDepthAtlas.value, 0.25, 0.5);
      const testT1 = readD(b.p.uniforms.uAshfoxSunDepthAtlas.value, 0.75, 0.5);
      const testSc = readD((b.mesh.material as THREE.ShaderMaterial).uniforms.uDepthTex!.value, 0.75, 0.75);
      sc.scissorTest = true; sc.scissor.set(1, 1, 3, 3); renderer.setRenderTarget(sc);
      const origBlit = gl.blitFramebuffer.bind(gl);
      gl.blitFramebuffer = () => { renderer.state.scissor(new THREE.Vector4(0, 0, 1, 1)); throw new Error('blit boom'); };
      let threwC = false, threwS = false;
      try { b.p.syncCascadeDepth(renderer, csm); } catch { threwC = true; }
      const trC = snap(true, [1, 1, 3, 3], prevRead, prevDraw);
      try { runScene(b); } catch { threwS = true; }
      const trS = snap(true, [1, 1, 3, 3], prevRead, prevDraw);
      gl.blitFramebuffer = origBlit;
      sc.scissorTest = false; renderer.setRenderTarget(sc);
      b.p.syncCascadeDepth(renderer, csm); const offC = !gl.isEnabled(gl.SCISSOR_TEST);
      runScene(b); const offS = !gl.isEnabled(gl.SCISSOR_TEST);
      const m1b = mkRt(128, 128); fillD(m1b, 0.4); csm.lights[1]!.shadow.map = m1b;
      sc.scissorTest = true; sc.scissor.set(2, 2, 3, 3); renderer.setRenderTarget(sc);
      b.p.syncCascadeDepth(renderer, csm);
      const rawOk = snap(true, [2, 2, 3, 3], prevRead, prevDraw);
      renderer.setScissorTest(false); const rawCache = !gl.isEnabled(gl.SCISSOR_TEST);
      const rawT1 = readD(b.p.uniforms.uAshfoxSunDepthAtlas.value, 0.75, 0.5);
      m1b.depthTexture?.dispose(); m1b.dispose();
      sunScissorOk = testT0 === ctrlT0 && testT1 === ctrlT1 && Math.abs(ctrlT1 - 76) <= 2 && testSc === ctrlSc &&
        Math.abs(ctrlSc - 76) <= 2 && Math.abs(rawT1 - 102) <= 2 && afterC && afterS && cacheOk &&
        threwC && threwS && trC && trS && offC && offS && rawOk && rawCache;
      sunScissorDiag = JSON.stringify({ ctrlT0, testT0, ctrlT1, testT1, ctrlSc, testSc, rawT1, afterC, afterS, cacheOk, threwC, threwS, trC, trS, offC, offS, rawOk, rawCache });
    } finally {
      renderer.autoClear = prevAuto; renderer.setScissorTest(false); renderer.setRenderTarget(null);
      a.p.dispose(); b.p.dispose(); sampleQuad.geometry.dispose(); sampleMat.dispose();
      for (const rt of [m0, m1, sc, pxRt]) { rt.depthTexture?.dispose(); rt.dispose(); }
    }
  }

  const glErr = gl.getError();
  const leakedTextures = renderer.info.memory.textures - baseTextures;
  renderer.dispose();
  return {
    parityDiffs,
    shadowDarkensWall,
    promotionClearedShadow,
    groupHideBrightened,
    groupRestoreMatched,
    movedLightMatched,
    nonZeroFaceShadowed,
    scheduledFadeExact,
    scheduledLampUnchanged,
    pooledReassignZeroAlloc,
    fixedMembership,
    unshadowedSlotOk,
    errorRestored,
    sunScissorOk,
    sunScissorDiag,
    glErr,
    leakedTextures,
  };
}
`;

const runPointShadows = async (): Promise<void> => {
  const res = await runBrowserModule<{
    parityDiffs: number[];
    shadowDarkensWall: boolean;
    promotionClearedShadow: boolean;
    groupHideBrightened: boolean;
    groupRestoreMatched: boolean;
    movedLightMatched: boolean;
    nonZeroFaceShadowed: boolean;
    scheduledFadeExact: boolean;
    scheduledLampUnchanged: boolean;
    pooledReassignZeroAlloc: boolean;
    fixedMembership: boolean;
    unshadowedSlotOk: boolean;
    errorRestored: boolean;
    sunScissorOk: boolean;
    sunScissorDiag: string;
    glErr: number;
    leakedTextures: number;
  }>(BROWSER_POINT_SHADOWS, undefined, path.resolve(__dirname, '../support'));
  assert.equal(res.glErr, 0, 'zero WebGL2 errors across point-shadow tests');
  assert.equal(res.shadowDarkensWall, true, 'real point shadow darkens receiver behind occluders');
  for (const [i, diff] of res.parityDiffs.entries()) {
    assert.ok(
      diff <= 2,
      `position ${i}: static+dynamic depth blit matches fresh bake (diff=${diff})`,
    );
  }
  assert.equal(
    res.promotionClearedShadow,
    true,
    'explicit dynamic promotion erased static footprint',
  );
  assert.equal(res.groupHideBrightened, true, 'hiding multi-material groups updates shadow pixels');
  assert.equal(
    res.groupRestoreMatched,
    true,
    'restoring multi-material groups restores shadow pixels',
  );
  assert.equal(res.movedLightMatched, true, 'moving a lamp after idle frames invalidates cube');
  assert.equal(
    res.nonZeroFaceShadowed,
    true,
    'non-zero cube faces (-Z) receive casters on initial 6-face activation batch',
  );
  assert.equal(
    res.scheduledFadeExact,
    true,
    'shadow fades in cleanly after all 6 cube faces render',
  );
  assert.equal(
    res.scheduledLampUnchanged,
    true,
    'scheduled lamp output stays full across activation',
  );
  assert.equal(
    res.pooledReassignZeroAlloc,
    true,
    'reassigned shadow slots reuse pooled cube targets with zero FBO/texture allocations',
  );
  assert.equal(res.fixedMembership, true, 'slot visibility and castShadow membership stay fixed');
  assert.equal(res.unshadowedSlotOk, true, 'unshadowed/shadow slot reuse & budgets stay clean');
  assert.equal(
    res.errorRestored,
    true,
    'face programs warm; renderer & caster state restored on face draw error',
  );
  assert.equal(
    res.sunScissorOk,
    true,
    `sun depth blits ignore caller scissor: ${res.sunScissorDiag}`,
  );
  assert.equal(res.leakedTextures, 0, 'zero leaked GPU textures after disposal');
  console.log('pointshadows: schedule vectors + real WebGL2 depth-blit cubemap shadows verified');
};

registerTest(runPointShadows());
