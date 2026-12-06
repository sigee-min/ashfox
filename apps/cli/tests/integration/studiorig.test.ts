import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { exportProject } from '../../../../packages/engine-core/tests/export/fixture';
import { loadModelGlbScene } from '../../../../packages/render-core/src/glbModel';
import { isThreeMesh } from '../../../../packages/render-core/src/threeGuards';
import {
  STRUCTURE_LIGHTING_PROFILES,
  STUDIO_LIGHTING_PROFILE,
  addViewportLighting,
} from '../../../../packages/render-core/src/viewportEnvironment';
import { frameStructureShadows } from '../../../../packages/render-core/src/structureRender';

// Studio light parity (sweep #13, #14): capture, structure sheets, the dev
// viewer and landing all light through one rig and one profile owner.
const named = <T extends THREE.Light>(
  scene: THREE.Scene,
  name: string,
  kind: new (...args: never[]) => T,
): T => {
  const light = scene.getObjectByName(name);
  assert.ok(light instanceof kind, `rig has ${name}`);
  return light;
};
type StudioLightingProfile = typeof STUDIO_LIGHTING_PROFILE;
// Rig object names are the contract the profile applier finds lights by.
const STUDIO_LIGHT_NAMES = {
  hemisphere: 'ashfoxStudioHemisphere',
  key: 'ashfoxStudioKey',
  fill: 'ashfoxStudioFill',
  rim: 'ashfoxStudioRim',
} as const;
const hex = (color: THREE.Color): string => `#${color.getHexString()}`;
const expectProfile = (scene: THREE.Scene, p: StudioLightingProfile, label: string): void => {
  const hemi = named(scene, STUDIO_LIGHT_NAMES.hemisphere, THREE.HemisphereLight);
  const key = named(scene, STUDIO_LIGHT_NAMES.key, THREE.DirectionalLight);
  const fill = named(scene, STUDIO_LIGHT_NAMES.fill, THREE.DirectionalLight);
  const rim = named(scene, STUDIO_LIGHT_NAMES.rim, THREE.DirectionalLight);
  assert.equal(hex(hemi.color), p.hemisphereSky, `${label}: hemisphere sky`);
  assert.equal(hex(hemi.groundColor), p.hemisphereGround, `${label}: ground`);
  assert.equal(hemi.intensity, p.hemisphereIntensity, `${label}: hemisphere intensity`);
  assert.equal(hex(key.color), p.keyColor, `${label}: key colour`);
  assert.equal(key.intensity, p.keyIntensity, `${label}: key intensity`);
  assert.equal(hex(fill.color), p.fillColor, `${label}: fill colour`);
  assert.equal(fill.intensity, p.fillIntensity, `${label}: fill intensity`);
  assert.deepEqual(fill.position.toArray(), [...p.fillPosition], `${label}: fill position`);
  assert.equal(hex(rim.color), p.rimColor, `${label}: rim keeps its own colour`);
  assert.equal(rim.intensity, p.rimIntensity, `${label}: rim intensity`);
  assert.deepEqual(rim.position.toArray(), [...p.rimPosition], `${label}: rim position`);
};

assert.equal(STRUCTURE_LIGHTING_PROFILES.day, STUDIO_LIGHTING_PROFILE, 'day is the studio profile');

const scene = new THREE.Scene();
const rig = addViewportLighting(scene);
assert.equal(rig.hemisphere.name, STUDIO_LIGHT_NAMES.hemisphere);
assert.equal(rig.key.name, STUDIO_LIGHT_NAMES.key);
assert.equal(rig.fill.name, STUDIO_LIGHT_NAMES.fill);
assert.equal(rig.rim.name, STUDIO_LIGHT_NAMES.rim);
assert.ok(rig.key.castShadow && !rig.fill.castShadow && !rig.rim.castShadow, 'only key casts');
expectProfile(scene, STUDIO_LIGHTING_PROFILE, 'capture rig');

const bounds = new THREE.Box3(new THREE.Vector3(-6, 0, -6), new THREE.Vector3(6, 9, 6));
frameStructureShadows(scene, bounds, false);
expectProfile(scene, STUDIO_LIGHTING_PROFILE, 'structure day');
frameStructureShadows(scene, bounds, true);
expectProfile(scene, STRUCTURE_LIGHTING_PROFILES.twilight, 'structure twilight');
frameStructureShadows(scene, bounds, false);
expectProfile(scene, STUDIO_LIGHTING_PROFILE, 'structure day after twilight on a reused surface');

assert.throws(
  () => frameStructureShadows(new THREE.Scene(), bounds, false),
  /Studio light rig is missing/,
  'structure lighting fails closed without the studio rig',
);

const devSceneSrc = fs.readFileSync(
  path.resolve(__dirname, '../../../../packages/render-core/src/devViewer/scene.ts'),
  'utf8',
);
assert.match(
  devSceneSrc,
  /mountModelContent[\s\S]*loadModelGlbScene\(doc,[\s\S]*preservePartNodes:\s*true/,
  'devViewer mountModelContent preserves part nodes for per-part userData.nodeId inspection',
);

const runPartNodeCheck = async (): Promise<void> => {
  const doc = exportProject().document;
  const partModel = await loadModelGlbScene(doc, {
    showSkeleton: true,
    showTextures: false,
    showWireframe: false,
    preservePartNodes: true,
  });
  const partIds = partModel.selectable
    .filter((o): o is THREE.Mesh => isThreeMesh(o) && !o.userData.overlay)
    .map((m) => m.userData.nodeId)
    .filter((id): id is string => typeof id === 'string');
  assert.ok(partIds.length > 0, 'preservePartNodes assigns userData.nodeId to part meshes');
  for (const id of partIds) {
    const node = doc.scene.nodes[id];
    assert.ok(node && (node.kind === 'cube' || node.kind === 'plane'), `part id ${id} exists`);
  }
  partModel.dispose();
  console.log('studio rig parity tests passed');
};
void runPartNodeCheck();
