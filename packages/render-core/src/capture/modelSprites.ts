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
  const screen = (point: THREE.Vector3, margin = 0, edge = false) => {
    let x = ((1 + point.x) * width) / 2,
      y = ((1 - point.y) * height) / 2;
    if (edge) {
      x = stableEdge(x);
      y = stableEdge(y);
    }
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
  const clip = new THREE.Matrix4().multiplyMatrices(
    camera.projectionMatrix,
    camera.matrixWorldInverse,
  );
  return {
    camera,
    project: (point: THREE.Vector3, margin = 0) => screen(point.project(camera), margin),
    bounds: (node: THREE.Object3D) => hitBounds(node, clip, (point) => screen(point, 0, true)),
  };
}

// Integer pixel edges can drift by a few ulps after the camera translation cancels.
const stableEdge = (value: number) =>
  Math.abs(value - Math.round(value)) < 1e-9 ? Math.round(value) : value;

function hitBounds(
  node: THREE.Object3D,
  clip: THREE.Matrix4,
  screen: (p: THREE.Vector3) => { x: number; y: number },
) {
  const { shape, size, radius, height } = node.userData.ashfox.hitzone;
  const matrix = new THREE.Matrix4().multiplyMatrices(clip, node.matrixWorld);
  const center = new THREE.Vector3().setFromMatrixPosition(matrix);
  // Each row is a clip axis expressed in local coordinates, including parent scale.
  const extent = (i: number) => {
    const e = matrix.elements;
    const x = Math.abs(e[i]!),
      y = Math.abs(e[i + 4]!),
      z = Math.abs(e[i + 8]!);
    if (shape === 'box') return (x * size[0] + y * size[1] + z * size[2]) / 2;
    const segment = shape === 'capsule' ? height / 2 - radius : 0;
    return radius * Math.hypot(x, y, z) + y * segment;
  };
  const reach = new THREE.Vector3(extent(0), extent(1), extent(2));

  const lo = screen(center.clone().sub(reach));
  const hi = screen(center.add(reach));
  const x = Math.floor(lo.x),
    y = Math.floor(hi.y);
  return {
    kind: 'hurt' as const,
    x,
    y,
    w: Math.ceil(hi.x) - x,
    h: Math.ceil(lo.y) - y,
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
  return ({ project, bounds }: ReturnType<typeof orthographic>, margin: number) => {
    const p = new THREE.Vector3();
    root.traverseVisible((node) => {
      if (!(node instanceof THREE.Mesh)) return;
      for (let i = 0; i < node.geometry.attributes.position.count; i++)
        project(node.getVertexPosition(i, p).applyMatrix4(node.matrixWorld), margin);
    });
    const sockets = Object.fromEntries(
      Object.entries(anchors).map(([id, node]) => [id, project(node.getWorldPosition(p))]),
    );
    return { sockets, hitboxes: zones.map(bounds) };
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
      const projection = orthographic(view, direction);
      for (const tick of view.ticks) {
        model.poseAt(clip.name, tick / view.ticksPerSecond);
        const geometry = projectGuides(projection, view.outline ? 1 : 0);
        renderer.render(scene, projection.camera);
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
