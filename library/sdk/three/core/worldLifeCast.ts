import * as THREE from 'three';
import { markPointCasterDynamic, markPointCasterMotion } from './shadowCasters';
import { threeAdapter } from './adapter';
import {
  lifeHash,
  lifeWithinReach,
  type LifeGroundPoint,
  type LifeVector,
  type LifeWalker,
} from './worldLifeWalk';

/** Dye mode: 0 = fixed colour, 1 = per-animal coat dye. */
type LifeBox = readonly [
  size: LifeVector,
  center: LifeVector,
  color: number,
  swing?: number,
  dyeMode?: 0 | 1,
];

const LIFE_LEGS = (x: number, z: number, h: number, w: number, color: number): LifeBox[] => [
  [[w, h, w], [x, h / 2, z], color, 1],
  [[w, h, w], [-x, h / 2, z], color, -1],
  [[w, h, w], [x, h / 2, -z], color, -1],
  [[w, h, w], [-x, h / 2, -z], color, 1],
];

/** Voxel bodies of the world animals; residents render as showcase humanoids instead. */
const LIFE_BODIES: Readonly<Record<string, readonly LifeBox[]>> = {
  chicken: [
    [[0.04, 0.12, 0.04], [0.05, 0.06, 0], 0xd69a3a, 1],
    [[0.04, 0.12, 0.04], [-0.05, 0.06, 0], 0xd69a3a, -1],
    [[0.22, 0.18, 0.28], [0, 0.21, 0], 0xffffff, 0, 1],
    [[0.05, 0.12, 0.2], [0.12, 0.21, -0.01], 0xe6ded0, 0, 1],
    [[0.05, 0.12, 0.2], [-0.12, 0.21, -0.01], 0xe6ded0, 0, 1],
    [[0.12, 0.16, 0.08], [0, 0.34, -0.16], 0xded6c8, 0, 1],
    [[0.08, 0.1, 0.06], [0, 0.42, -0.2], 0xd4ccbe, 0, 1],
    [[0.11, 0.18, 0.11], [0, 0.38, 0.13], 0xffffff, 0, 1],
    [[0.05, 0.04, 0.07], [0, 0.39, 0.21], 0xe0a030],
    [[0.04, 0.06, 0.09], [0, 0.5, 0.13], 0xc42a20],
    [[0.04, 0.05, 0.04], [0, 0.34, 0.19], 0xc42a20],
  ],
  sheep: [
    ...LIFE_LEGS(0.14, 0.26, 0.36, 0.11, 0x3b332d),
    [[0.52, 0.48, 0.86], [0, 0.57, 0], 0xeae4d6],
    [[0.58, 0.36, 0.72], [0, 0.58, -0.02], 0xf2ece0],
    [[0.16, 0.16, 0.14], [0, 0.58, -0.46], 0xe6e0d2],
    [[0.26, 0.28, 0.28], [0, 0.76, 0.5], 0x4a4038],
    [[0.3, 0.14, 0.22], [0, 0.92, 0.44], 0xf2ece0],
    [[0.1, 0.06, 0.08], [0.16, 0.82, 0.46], 0x423830],
    [[0.1, 0.06, 0.08], [-0.16, 0.82, 0.46], 0x423830],
  ],
  cow: [
    ...LIFE_LEGS(0.2, 0.46, 0.6, 0.16, 0xe2d8c8),
    [[0.66, 0.62, 1.3], [0, 0.9, 0], 0xffffff, 0, 1],
    [[0.68, 0.32, 0.44], [0, 0.98, -0.18], 0xe6dccb],
    [[0.08, 0.46, 0.08], [0, 0.86, -0.68], 0x4a3426],
    [[0.36, 0.38, 0.42], [0, 1.22, 0.82], 0xffffff, 0, 1],
    [[0.3, 0.18, 0.12], [0, 1.1, 1.06], 0xd8b49c],
    [[0.12, 0.08, 0.08], [0.22, 1.32, 0.76], 0x5c3e2c],
    [[0.12, 0.08, 0.08], [-0.22, 1.32, 0.76], 0x5c3e2c],
    [[0.58, 0.07, 0.07], [0, 1.44, 0.74], 0xd9ceb4],
  ],
};

const LIFE_DYES: Readonly<Record<string, readonly number[]>> = {
  chicken: [0xece6da, 0xa65f2e, 0x4c3a30],
  cow: [0x5d3d2a, 0x39302c],
};

const LIFE_GAIT: Readonly<Record<string, number>> = { chicken: 14 };

function buildLifeBody(boxes: readonly LifeBox[]): THREE.BufferGeometry {
  const position: number[] = [];
  const normal: number[] = [];
  const color: number[] = [];
  const limb: number[] = [];
  const index: number[] = [];
  const tint = new THREE.Color();
  for (const [size, center, hex, swing = 0, dyeMode = 0] of boxes) {
    const box = new THREE.BoxGeometry(...size);
    const base = position.length / 3;
    const at = box.attributes.position!;
    const facing = box.attributes.normal!;
    tint.set(hex);
    const pivot = center[1] + size[1] / 2;
    for (let i = 0; i < at.count; i += 1) {
      position.push(at.getX(i) + center[0], at.getY(i) + center[1], at.getZ(i) + center[2]);
      normal.push(facing.getX(i), facing.getY(i), facing.getZ(i));
      color.push(tint.r, tint.g, tint.b);
      limb.push(swing, pivot, dyeMode);
    }
    for (const i of box.index!.array) index.push(base + i);
    box.dispose();
  }
  const body = new THREE.BufferGeometry();
  body.setAttribute('position', new THREE.Float32BufferAttribute(position, 3));
  body.setAttribute('normal', new THREE.Float32BufferAttribute(normal, 3));
  body.setAttribute('color', new THREE.Float32BufferAttribute(color, 3));
  body.setAttribute('aLimb', new THREE.Float32BufferAttribute(limb, 3));
  body.setIndex(index);
  return body;
}

const lifeLimbPars = `
  attribute vec3 aLimb;
  attribute vec3 aDye;
  attribute vec2 aStride;
`;
const lifePoseMath = `
  float lifeSwing = sin(aStride.x) * aStride.y * aLimb.x * 0.62;
  mat2 lifeTurn = mat2(cos(lifeSwing), sin(lifeSwing), -sin(lifeSwing), cos(lifeSwing));
`;
const lifeLimbPosition = `
  #include <begin_vertex>
  transformed.y -= aLimb.y;
  transformed.yz = lifeTurn * transformed.yz;
  transformed.y += aLimb.y;
`;
const lifeDyeColor = `
  #include <color_vertex>
  vColor.rgb *= aLimb.z > 0.5 ? aDye : vec3(1.0);
`;

function createLifeBodyMaterial(): THREE.MeshStandardMaterial {
  const material = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.86,
    metalness: 0,
  });
  material.name = 'ashfox_life_body';
  threeAdapter().materialHooks.install(material, {
    cacheKey: () => 'ashfox-life-animal-v3',
    compile: (shader) => {
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>\n${lifeLimbPars}`)
        .replace(
          '#include <beginnormal_vertex>',
          `#include <beginnormal_vertex>\n${lifePoseMath}\nobjectNormal.yz = lifeTurn * objectNormal.yz;`,
        )
        .replace('#include <begin_vertex>', lifeLimbPosition)
        .replace('#include <color_vertex>', lifeDyeColor);
    },
  });
  return material;
}

function patchLifeShadowMaterial(material: THREE.Material): THREE.Material {
  threeAdapter().materialHooks.install(material, {
    cacheKey: () => 'ashfox-life-animal-shadow-v2',
    compile: (shader) => {
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>\n${lifeLimbPars}`)
        .replace('#include <begin_vertex>', `${lifePoseMath}\n${lifeLimbPosition}`);
    },
  });
  return material;
}

/** How far an animal leans over its forage, from its activity and its own clock. */
function lifeLean(activity: string, beat: number): number {
  return activity === 'forage' ? 0.3 + 0.3 * Math.max(0, Math.sin(beat * 5)) : 0;
}

class LifeTroupe {
  readonly mesh: THREE.InstancedMesh;
  private readonly stride: THREE.InstancedBufferAttribute;
  private readonly matrix = new THREE.Matrix4();
  private readonly turn = new THREE.Quaternion();
  private readonly pose = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly scale = new THREE.Vector3();
  private readonly gait: number;

  constructor(
    kind: string,
    materials: readonly [THREE.Material, THREE.Material, THREE.Material],
    private readonly walkers: readonly LifeWalker[],
  ) {
    const body = buildLifeBody(LIFE_BODIES[kind]!);
    const dyes = walkers.flatMap((w) => {
      const choices = LIFE_DYES[kind] ?? [0xffffff];
      return new THREE.Color(choices[Math.floor(lifeHash(w.id, 3) * choices.length)]).toArray();
    });
    body.setAttribute('aDye', new THREE.InstancedBufferAttribute(new Float32Array(dyes), 3));
    this.stride = new THREE.InstancedBufferAttribute(new Float32Array(walkers.length * 2), 2);
    this.stride.setUsage(THREE.DynamicDrawUsage);
    body.setAttribute('aStride', this.stride);
    this.mesh = new THREE.InstancedMesh(body, materials[0], walkers.length);
    this.mesh.customDepthMaterial = materials[1];
    this.mesh.customDistanceMaterial = materials[2];
    this.mesh.name = `ashfoxWorldLife_${kind}`;
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = true;
    this.mesh.receiveShadow = true;
    markPointCasterDynamic(this.mesh);
    this.mesh.raycast = () => {};
    this.gait = LIFE_GAIT[kind] ?? 4;
  }

  /** Poses every animal in sight; whoever is penned away or too far shrinks to nothing. */
  draw(elapsed: number, viewer: LifeGroundPoint | undefined, reach: number): void {
    let isAnyoneOut = false;
    for (let i = 0; i < this.walkers.length; i += 1) {
      const w = this.walkers[i]!;
      const size = lifeWithinReach(w, viewer, reach) ? w.shown : 0;
      if (size > 0) isAnyoneOut = true;
      const beat = elapsed + i * 1.7;
      this.pose.set(lifeLean(w.activity, beat) * (1 - w.stride), w.heading, 0);
      this.turn.setFromEuler(this.pose);
      this.scale.setScalar(size);
      this.matrix.compose(w.visualPosition, this.turn, this.scale);
      this.mesh.setMatrixAt(i, this.matrix);
      this.stride.setXY(i, beat * this.gait, w.stride);
    }
    this.mesh.visible = isAnyoneOut;
    this.mesh.instanceMatrix.needsUpdate = true;
    this.stride.needsUpdate = true;
    if (isAnyoneOut) markPointCasterMotion(this.mesh);
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.mesh.dispose();
  }
}

/** Crafted voxel bodies for the world animals, one draw call per species. */
export class LifeCast {
  readonly meshes: readonly THREE.InstancedMesh[];
  private readonly troupes: readonly LifeTroupe[];
  private readonly materials = [
    createLifeBodyMaterial(),
    patchLifeShadowMaterial(new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking })),
    patchLifeShadowMaterial(new THREE.MeshDistanceMaterial()),
  ] as const;

  constructor(animals: readonly LifeWalker[]) {
    const unknown = animals.find((w) => !LIFE_BODIES[w.role]);
    if (unknown) throw new Error(`Ashfox world life has no body for species "${unknown.role}"`);
    this.troupes = Object.keys(LIFE_BODIES)
      .map((kind) => ({ kind, members: animals.filter((w) => w.role === kind) }))
      .filter(({ members }) => members.length > 0)
      .map(({ kind, members }) => new LifeTroupe(kind, this.materials, members));
    this.meshes = this.troupes.map((t) => t.mesh);
  }

  draw(elapsed: number, viewer: LifeGroundPoint | undefined, reach: number): void {
    for (let i = 0; i < this.troupes.length; i += 1) this.troupes[i]!.draw(elapsed, viewer, reach);
  }

  dispose(): void {
    for (const troupe of this.troupes) troupe.dispose();
    for (const material of this.materials) material.dispose();
  }
}
