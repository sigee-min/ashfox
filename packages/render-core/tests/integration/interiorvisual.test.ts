import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, test } from 'node:test';
import * as chrome from '../../../../packages/engine-core/tests/support/chromeHarness';
import { CSM_PAGE, CSM_RENDERER } from '../../../../packages/engine-core/tests/support/csm';
import {
  REGIONAL_PAGE,
  regionalFixture,
} from '../../../../packages/engine-core/tests/support/regionalworld';
import * as see from './support/interiordetect';

// A 6 x 6 x 3 room with a 2 x 1.2 window in the far wall. Camera (0, 1.6, 2.6) toward (0, 1, -3),
// 70 degrees, 240 x 160. Each variant switches one thing on.
const SCENES = `
import * as THREE from 'three';
import { encodeBase64Bytes } from '../../../internal-contracts/src';
import { LookPostOutput } from '../../../../packages/render-core/src/lookPost';
import { configureStudioRenderer } from '../../../../packages/render-core/src/viewportEnvironment';
import { captureLinear, distanceMaterial } from './support/interiordetect';
const POINTS = { lit: [0, 0, -1], shade: [-2.2, 0, -1], white: [-0.5, 1.6, -4.5], black: [0.5, 1.6, -4.5],
  beside: [1.75, 0, -0.5], mirror: [-1.75, 0, -0.5], left: [-2.5, 2.6, -3], right: [2.5, 2.6, -3],
  dim: [-0.6, 1.4, 1], middle: [0, 1.4, 1], bright: [0.6, 1.4, 1] };
// Width, height, depth, x, y, z: floor, ceiling, side walls, near wall, far wall around the window.
const SHELL = [[6.4, 0.2, 6.4, 0, -0.1, 0], [6.4, 0.2, 6.4, 0, 3.1, 0], [0.2, 3, 6.4, -3.1, 1.5, 0],
  [0.2, 3, 6.4, 3.1, 1.5, 0], [6.4, 3, 0.2, 0, 1.5, 3.1], [2.2, 3, 0.2, -2.1, 1.5, -3.1],
  [2.2, 3, 0.2, 2.1, 1.5, -3.1], [2, 1, 0.2, 0, 0.5, -3.1], [2, 0.8, 0.2, 0, 2.6, -3.1]];
// Both faces cast, so a concave corner does not compare a wall with its own depth.
const paint = (extra) =>
  new THREE.MeshStandardMaterial({ color: '#909090', shadowSide: THREE.DoubleSide, ...extra });
function checker(aliased) {
  const data = new Uint8Array(64 * 64 * 4).map((_, i) =>
    i % 4 === 3 || ((i >> 2) + (i >> 8)) % 2 ? 255 : 40);
  const map = new THREE.DataTexture(data, 64, 64);
  map.wrapS = map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(6, 6);
  map.generateMipmaps = !aliased;
  map.minFilter = aliased ? THREE.NearestFilter : THREE.LinearMipmapLinearFilter;
  map.anisotropy = aliased ? 1 : 8;
  map.needsUpdate = true;
  return map;
}
// Neutral texels of linear 1, 2 and 4, each 0.6 wide; the end texels clamp out to fill the view.
function ramp(gain) {
  const data = new Float32Array([1, 1, 1, 1, 2, 2, 2, 1, 4, 4, 4, 1]);
  const map = new THREE.DataTexture(data, 3, 1, THREE.RGBAFormat, THREE.FloatType);
  map.repeat.set(10 / 3, 1);
  map.offset.set(-7 / 6, 0);
  map.needsUpdate = true;
  return new THREE.MeshBasicMaterial({ map, color: new THREE.Color().setScalar(gain) });
}
// The final 8-bit output as code values, rows from the bottom up like captureLinear.
function captureDisplay(renderer, draw) {
  draw();
  const gl = renderer.getContext();
  const codes = new Uint8Array(240 * 160 * 4);
  gl.readPixels(0, 0, 240, 160, gl.RGBA, gl.UNSIGNED_BYTE, codes);
  const data = new Uint8Array(new Float32Array(codes).buffer);
  return { width: 240, height: 160, data: encodeBase64Bytes(data) };
}
function room(v) {
  const scene = new THREE.Scene();
  const box = ([w, h, d, x, y, z], material = paint(), casts = true) => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), material);
    mesh.position.set(x, y, z);
    Object.assign(mesh, { castShadow: casts, receiveShadow: true });
    scene.add(mesh);
    return mesh;
  };
  const floor = v.texture && paint({ color: '#ffffff', map: checker(v.texture === 'aliased') });
  SHELL.forEach((size, i) => box(size, i === 0 && floor ? floor : undefined));
  // The board overlaps the wall pieces, so no shadow seam stays open around it.
  if (v.board) box([2.2, 1.4, 0.2, 0, 1.6, -3.11]);
  if (v.pane) box([2, 1.2, 0.05, 0, 1.6, -3.1], paint({ transparent: true, opacity: v.pane }), false);
  if (v.card) for (const [x, color] of [[-0.6, '#ffffff'], [0.6, '#000000']])
    box([1.2, 1.2, 0.1, x, 1.6, -4.55], new THREE.MeshBasicMaterial({ color }), false);
  if (v.ramp) box([6, 4, 0.02, 0, 1.4, 1], ramp(v.ramp), false);
  const prop = v.lift !== undefined &&
    box([0.8, 0.8, 0.8, 1.2, 0.4 + v.lift, -0.8], paint(), !v.shadowless);
  const light = (node, x, y, z, casts = true) => {
    node.position.set(x, y, z);
    node.castShadow = casts;
    Object.assign(node.shadow, { bias: -0.002, normalBias: 0.02 });
    node.shadow.mapSize.set(1024, 1024);
    node.shadow.camera.far = 20; // bias is a share of this range
    scene.add(node);
  };
  if (v.lamp) light(new THREE.PointLight('#ffb46b', v.lamp), 0, 2.8, -0.8);
  if (v.outside) light(new THREE.PointLight('#ffb46b', 60), 0, 1.5, -5, v.outside === 'shadowed');
  if (v.sun) {
    const sun = new THREE.DirectionalLight('#ffffff', v.sun);
    sun.target.position.set(0, 0, -1);
    Object.assign(sun.shadow.camera, { left: -8, right: 8, top: 8, bottom: -8 });
    light(sun, 0, 4.8, -7);
    scene.add(sun.target);
  }
  return { scene, prop };
}
export function run(variants) {
  const renderer = new THREE.WebGLRenderer();
  renderer.setSize(240, 160, false);
  configureStudioRenderer(renderer);
  const camera = new THREE.PerspectiveCamera(70, 1.5, 0.05, 50);
  camera.position.set(0, 1.6, 2.6);
  camera.lookAt(0, 1, -3);
  camera.updateMatrixWorld();
  const at = Object.fromEntries(Object.entries(POINTS).map(([name, point]) => {
    const p = new THREE.Vector3(...point).project(camera);
    return [name, [(p.x + 1) * 120, (p.y + 1) * 80]];
  }));
  const shots = variants.map((v) => {
    const { scene, prop } = room(v);
    renderer.clippingPlanes = v.cut ? [new THREE.Plane(new THREE.Vector3(0, -1, 0), v.cut)] : [];
    // A ramp is judged on the world renderer's public output at fixed exposure. Temporal
    // antialiasing is off, so a still scene repeats exactly like the linear captures.
    const output = v.ramp && new LookPostOutput(renderer, scene);
    const draw = () => output
      ? captureDisplay(renderer, () => output.render(camera, { exposureEv: 0, taa: false }))
      : captureLinear(renderer, 240, 160, () => renderer.render(scene, camera));
    // Textured variants move the camera by a quarter pixel per frame; still ones repeat exactly.
    const frames = [0, 0.25, 0.5, 0.75].map((move) => {
      const offset = v.texture ? move : 0;
      camera.setViewOffset(240, 160, offset, offset, 240, 160);
      return draw();
    });
    camera.clearViewOffset();
    if (output) output.dispose();
    if (!prop) return { frames };
    scene.overrideMaterial = distanceMaterial();
    const only = (alone) => {
      for (const node of scene.children) node.visible = (node === prop) === alone;
      return draw();
    };
    return { frames, prop: only(true), support: only(false) };
  });
  renderer.dispose();
  return { at, shots };
}
`;

type Wire = { frames: see.Frame<string>[]; prop?: see.Frame<string>; support?: see.Frame<string> };
type Points = Readonly<Record<string, see.Pixel>>;
type Shot = { frames: see.Frame[]; prop?: see.Frame; support?: see.Frame; at: Points };

const upper = (s: Shot) => see.coverage(s.frames[0]!, [s.at.left!, s.at.right!]);
const behind = (s: Shot) => see.contrast(s.frames[0]!, s.at.white!, s.at.black!);
const sunlit = (s: Shot) => see.ratio(s.frames[0]!, s.at.lit!, s.at.shade!);
const leak = (s: Shot) => Math.max(...see.luminances(s.frames[0]!));
const gap = (s: Shot) => see.contactGap(s.prop!, s.support!);
const shimmer = (s: Shot) => see.temporalDeviation(s.frames);
const contact = (s: Shot) => see.ratio(s.frames[0]!, s.at.beside!, s.at.mirror!);
const rise = (s: Shot) => see.highlightStep(s.frames[0]!, [s.at.dim!, s.at.middle!, s.at.bright!]);

const LAMP = { lamp: 8 };
const PANE = { ...LAMP, card: true, pane: 0.15 };
const SUN = { lamp: 4, sun: 12 };
const SEALED = { board: true, outside: 'shadowed' };
const PROP = { ...LAMP, lift: 0 };
const TEXTURE = { ...LAMP, texture: 'mipmapped' };
// Name, measure, limit, accepted side (1: at least, -1: at most), good scene, defective scene.
// Repeated SwiftShader captures of a still scene differ by exactly 0 (asserted below), so each
// limit sits between the measured good and defective values written above its row.
const CONTROLS = [
  // upper wall points visible: 1; cut at 20% of the height: 0
  ['clipped room', upper, 1, 1, LAMP, { ...LAMP, cut: 0.6 }],
  // card contrast through the pane: 0.98; opaque: 0.004
  ['opaque pane', behind, 0.5, 1, PANE, { ...PANE, pane: 1 }],
  // sunlit over shaded floor: 60; boarded window: 2.0
  ['blocked light', sunlit, 10, 1, SUN, { ...SUN, board: true }],
  // brightest pixel, sealed and unlit, lamp outside: 0; wall casting no shadow: 0.40
  ['light through wall', leak, 0.001, -1, SEALED, { ...SEALED, outside: 'leaking' }],
  // distance step under the prop in blocks: -0.02; lifted 4/16 block: 0.57
  ['detached prop', gap, 0.1, -1, PROP, { ...LAMP, lift: 0.25 }],
  // deviation share over quarter-pixel moves: 0.041; nearest without mipmaps: 0.207
  ['texture shimmer', shimmer, 0.1, -1, TEXTURE, { ...LAMP, texture: 'aliased' }],
  // floor beside the prop over its mirror point: 0; prop casting no shadow: 0.99
  ['missing contact shadow', contact, 0.5, -1, PROP, { ...PROP, shadowless: true }],
  // smallest 8-bit step over linear 1, 2, 4: 13; 64 times brighter: 0. Rounding alone makes 1.
  ['clipped highlights', rise, 2, 1, { ramp: 1 }, { ramp: 64 }],
] as const;

after(chrome.closeSharedChrome);

test('each detector accepts its good scene and rejects the one with its defect', async () => {
  const variants = CONTROLS.flatMap((row) => [row[4], row[5]]);
  const { at, shots } = await chrome.runBrowserModule<{ at: Points; shots: Wire[] }, object[]>(
    SCENES,
    variants,
    __dirname,
  );
  for (const [i, wire] of shots.entries()) {
    const [name, measure, limit, side] = CONTROLS[i >> 1]!;
    const frames = wire.frames.map(see.decodeFrame);
    const prop = wire.prop && see.decodeFrame(wire.prop);
    const support = wire.support && see.decodeFrame(wire.support);
    const value = measure({ at, frames, prop, support });
    const label = `${name} ${i % 2 ? 'defect' : 'good'}`;
    const evidence = process.env.ASHFOX_EVIDENCE_DIR;
    if (evidence) fs.writeFileSync(`${evidence}/${label}.f32`, Buffer.from(frames[0]!.data.buffer));
    console.log(`${label}: ${value.toFixed(4)}`);
    assert.equal((value - limit) * side >= 0, i % 2 === 0, `${label} ${value}`);
    if (measure !== shimmer)
      for (const again of frames) assert.deepEqual(again.data, frames[0]!.data, label);
  }
});

test('a kiln lights its own room by day and night with no shadow slots', async () => {
  const pairs = await chrome.runBrowserModule<see.Frame<string>[][]>(
    `
    ${CSM_PAGE}
    ${REGIONAL_PAGE}
    import { openRegionalSource } from './packages/library/sdk/three/core/regionalSource';
    import { captureLinear } from './packages/render-core/tests/integration/support/interiordetect';
    export async function run(fixture) {
      const { fetchFn, transcoder } = await regionalPage(fixture);
      ${CSM_RENDERER}
      const scene = new THREE.Scene();
      const rt = createAshfoxRuntime({ scene, renderer, fetchFn });
      const world = await rt.loadWorld('current.json', {
        camera: expCam, transcoder, lighting: { maxLights: 1, shadowLights: 0 }
      });
      const source = await openRegionalSource('current.json', { fetchFn });
      const lots = [];
      for (const tile of source.index.tiles.values()) {
        if (tile.level || !tile.sections.placements) continue;
        const sections = await source.sections(tile, ['placements']);
        lots.push(...JSON.parse(new TextDecoder().decode(sections.get('placements'))));
      }
      const homes = lots.filter(p => source.index.header.archetypes[p.archetype].id === 'kit.hall');
      eq(homes.length, 2, 'published kiln placements');
      const [here, other] = homes;
      const pose = new THREE.Matrix4().makeRotationY(here.turn * Math.PI / 2);
      pose.setPosition(here.x, here.y / 2, here.z);
      expCam.position.set(7.5, 2.6, 8).applyMatrix4(pose);
      expCam.lookAt(new THREE.Vector3(3.5, 1.7, 8.5).applyMatrix4(pose));
      expCam.updateMatrixWorld();
      const stats = await world.streamAround(expCam);
      ok(stats.shown && !stats.failed && !stats.loading && !stats.uploads, JSON.stringify(stats));
      const draw = async (stage, lot, on) => {
        world.setTimeStage(stage);
        const origin = new THREE.Vector3(3, 2.85, 8)
          .applyAxisAngle(new THREE.Vector3(0, 1, 0), lot.turn * Math.PI / 2)
          .add(new THREE.Vector3(lot.x, lot.y / 2, lot.z));
        const hit = world.pickBlock(origin.toArray(), [0, -1.9, 0]);
        eq(hit?.blockId, world.blockId('fireplace'), 'hearth');
        const result = world.applyEdits(world.revision, [{ ...hit, state: Number(on) }]);
        ok(result.revision, JSON.stringify({ stage, hit, on, result }));
        world.updateStill(expCam, 1);
        const frame = captureLinear(renderer, 64, 48, () => renderer.render(scene, expCam));
        eq(gl.getError(), gl.NO_ERROR, 'kiln readback');
        await new Promise(resolve => requestAnimationFrame(resolve));
        return frame;
      };
      const frames = [];
      for (const stage of ['night', 'noon']) frames.push([
        await draw(stage, other, true), await draw(stage, other, false),
        await draw(stage, here, false), await draw(stage, here, true),
      ]);
      rt.dispose();
      renderer.dispose();
      return frames;
    }`,
    await regionalFixture(),
  );
  // The same patch below the hearth, before bloom and tone mapping.
  for (const frames of pairs) {
    const decoded = frames.map(see.decodeFrame);
    assert.ok(
      decoded[0]!.data.some((v, i) => i % 4 === 3 && v > 0),
      'no kiln geometry drawn',
    );
    const [both, local, off, repeat] = decoded.map((frame) => see.patch(frame, [32, 8]));
    const noise = Math.abs(local! - repeat!);
    assert.ok(Math.abs(both! - local!) <= noise, 'switching the other placement changes this room');
    assert.ok(local! - off! > noise, `kiln on ${local}, off ${off}, noise ${noise}`);
  }
});
