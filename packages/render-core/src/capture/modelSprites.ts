import * as THREE from 'three';
import type { ProjectDocument } from '@ashfox/engine-core';
import { encodeBase64Bytes } from '@ashfox/internal-contracts';
import { collectAnchors, isAshfoxLoopClip } from '../../../library/sdk/three/adapters/v185';
import type { CueBoundary } from '../../../library/sdk/language/motion';
import { loadModelGlbScene, type ModelGlbMetaOptions } from '../glbModel';

interface View {
  outline: boolean;
  width: number;
  height: number;
  scale: number;
  azimuth: number;
  elevation: number;
  pivot: { x: number; y: number };
  directions: number;
  clip: string;
  ticks: number[];
  ticksPerSecond: number;
}
function orthographic(view: View, direction: number) {
  const { width, height, scale, pivot, azimuth, elevation, directions } = view;
  const camera = new THREE.OrthographicCamera(
    -pivot.x / scale,
    (width - pivot.x) / scale,
    pivot.y / scale,
    (pivot.y - height) / scale,
    0.1,
    8192,
  );
  camera.position.setFromSphericalCoords(
    4096,
    THREE.MathUtils.degToRad(90 - elevation),
    THREE.MathUtils.degToRad(azimuth + (360 * direction) / directions),
  );
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();
  const project = (point: THREE.Vector3, margin = 0) => {
    point.project(camera);
    const x = ((1 + point.x) * width) / 2,
      y = ((1 - point.y) * height) / 2;
    if (!(
      x >= margin &&
      x <= width - margin &&
      y >= margin &&
      y <= height - margin &&
      Math.abs(point.z) <= 1
    ))
      throw new Error('Clipped model, outline, socket or hit volume in direction ' + direction);
    return { x, y };
  };
  return { camera, project };
}

type Project = ReturnType<typeof orthographic>['project'];
function hitBounds(node: THREE.Object3D, project: Project) {
  const { size, radius, height } = node.userData.ashfox.hitzone;
  const [w, h, d] = size ?? [2 * radius, height ?? 2 * radius, 2 * radius];
  const bounds = new THREE.Box2();
  for (const dx of [-w / 2, w / 2])
    for (const dy of [-h / 2, h / 2])
      for (const dz of [-d / 2, d / 2]) {
        const point = project(new THREE.Vector3(dx, dy, dz).applyMatrix4(node.matrixWorld));
        bounds.expandByPoint(new THREE.Vector2(point.x, point.y));
      }
  const { x, y } = bounds.min.floor();
  return {
    kind: 'hurt' as const,
    x,
    y,
    w: Math.ceil(bounds.max.x) - x,
    h: Math.ceil(bounds.max.y) - y,
  };
}

function pixelScene(root: THREE.Group) {
  const scene = new THREE.Scene();
  const light = new THREE.DirectionalLight(0xfff3de, 2.2);
  light.position.set(-3, 6, -4);
  scene.add(root, light, new THREE.HemisphereLight(0xfff9e7, 0xa1a8ca, 1.65));
  root.traverse((node) => {
    if (!(node instanceof THREE.Mesh)) return;
    for (const material of Array.isArray(node.material) ? node.material : [node.material]) {
      if (material.map) {
        material.map.minFilter = material.map.magFilter = THREE.NearestFilter;
        material.map.generateMipmaps = false;
        material.map.needsUpdate = true;
      }
      material.alphaTest = 0.5;
      material.transparent = false;
    }
  });
  return scene;
}

function guides(root: THREE.Group, cues: readonly CueBoundary[]) {
  const anchors = collectAnchors(root);
  const zones: THREE.Object3D[] = [];
  const joints = new Map<string, THREE.Object3D>();
  root.traverse((node) => {
    const meta = node.userData.ashfox;
    if (meta?.hitzone) zones.push(node);
    if (meta?.id) joints.set(meta.id, node);
  });
  for (const anchor of new Set(cues.map((c) => c.anchor))) {
    if (!anchor) continue;
    const joint = joints.get(anchor);
    if (Boolean(anchors[anchor]) === Boolean(joint))
      throw new Error('Missing or ambiguous cue anchor ' + anchor);
    if (joint) anchors[anchor] = joint;
  }
  return (project: Project, margin: number) => {
    const p = new THREE.Vector3();
    root.traverseVisible((node) => {
      if (!(node instanceof THREE.Mesh)) return;
      for (let i = 0; i < node.geometry.attributes.position.count; i++)
        project(node.getVertexPosition(i, p).applyMatrix4(node.matrixWorld), margin);
    });
    const sockets = Object.fromEntries(
      Object.entries(anchors).map(([id, node]) => [id, project(node.getWorldPosition(p))]),
    );
    return { sockets, hitboxes: zones.map((node) => hitBounds(node, project)) };
  };
}

export async function sampleModelSprites(input: {
  document: ProjectDocument;
  glbMeta: ModelGlbMetaOptions;
  view: View;
}) {
  const { view, glbMeta } = input;
  const model = await loadModelGlbScene(input.document, { glbMeta });
  let renderer: THREE.WebGLRenderer | undefined;
  try {
    const clip = model.clips.find((c) => c.name === view.clip);
    if (!clip) throw new Error('Unknown model clip ' + view.clip);
    const { ashfoxCues: cues = [] } = clip.userData as { ashfoxCues?: CueBoundary[] };
    const projectGuides = guides(model.root, cues);
    const scene = pixelScene(model.root);
    const { width, height } = view;
    renderer = new THREE.WebGLRenderer({ alpha: true, antialias: false });
    renderer.setSize(width, height, false);
    const gl = renderer.getContext();
    const pixels = new Uint8Array(width * height * 4);
    const frames = [];
    for (let direction = 0; direction < view.directions; direction++) {
      const { camera, project } = orthographic(view, direction);
      for (const tick of view.ticks) {
        model.poseAt(clip.name, tick / view.ticksPerSecond);
        const geometry = projectGuides(project, view.outline ? 1 : 0);
        renderer.render(scene, camera);
        gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        if (gl.isContextLost() || gl.getError() !== gl.NO_ERROR)
          throw new Error('Sprite readback failed');
        frames.push({ ...geometry, rgba: encodeBase64Bytes(pixels) });
      }
    }
    return { frames, cues, loop: isAshfoxLoopClip(clip) };
  } finally {
    model.dispose();
    renderer?.dispose();
    renderer?.forceContextLoss();
  }
}
