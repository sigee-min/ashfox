import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import * as MeshoptModule from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { deliverProductTarget } from '../../../asset-build/src/bundle/delivery/registry';
import { disposeGlbTree } from '../../../render-core/src/glbLoad';
import assert from 'node:assert/strict';
import { loadStdLibsCached } from './showcasecache';
import { compileTestModels } from './propbundle';
import { compileDirectoryWorkspace } from './camera';
import { hamletActor } from './hamlet';

import {
  loadWorldNpcKit,
  prepareAshfoxTemplate,
  type AshfoxCrowdMeta,
  type AshfoxTemplate,
  type AshfoxWorldNpcKit,
  type AshfoxWorldNpcLoader,
} from '../../../../packages/library/sdk/three/adapters/v185';
import type { WorldModelBinding } from '../../../../packages/library/sdk/spec/lifeModels';
import { WORLD_VEHICLE_MODELS } from './propmodel';
const isWorldVehicleModel = (id: string) =>
  Object.values(WORLD_VEHICLE_MODELS).some((m) => m === id);
import { worldNpcFile } from '../../../../packages/library/sdk/spec/worldManifest';

/** BAT rows per clip in the synthetic kit; clip `startRow` is its index times this. */
export const NPC_CLIP_ROWS = 2;
/** Clip rows in bake order, matching the humanoid clip set. */
export const NPC_CLIP_ORDER = ['idle', 'walk', 'sit', 'work'] as const;

const npcCrowdMeta = (): Omit<AshfoxCrowdMeta, 'texture' | 'meta'> => ({
  boneCount: 1,
  schemaVersion: 2,
  texelsPerBone: 3,
  width: 3,
  height: NPC_CLIP_ORDER.length * NPC_CLIP_ROWS,
  fps: 15,
  format: 'rgba16f',
  clips: Object.fromEntries(
    NPC_CLIP_ORDER.map((name, id) => [
      name,
      {
        id,
        startRow: id * NPC_CLIP_ROWS,
        frameCount: NPC_CLIP_ROWS,
        durationSeconds: NPC_CLIP_ROWS / 15,
        loop: 'loop',
      },
    ]),
  ),
});

/** A one-bone skinned humanoid stand-in: one skinned mesh, so one crowd draw call. */
export const syntheticNpcTemplate = (): AshfoxTemplate => {
  const geometry = new THREE.BoxGeometry(0.5, 1.8, 0.3);
  const vertices = geometry.getAttribute('position').count;
  geometry.setAttribute(
    'skinIndex',
    new THREE.Uint16BufferAttribute(new Uint16Array(vertices * 4), 4),
  );
  const weights = new Float32Array(vertices * 4);
  for (let i = 0; i < vertices; i += 1) weights[i * 4] = 1;
  geometry.setAttribute('skinWeight', new THREE.Float32BufferAttribute(weights, 4));
  const bone = new THREE.Bone();
  const mesh = new THREE.SkinnedMesh(geometry, new THREE.MeshLambertMaterial());
  mesh.add(bone);
  mesh.bind(new THREE.Skeleton([bone]));
  const scene = new THREE.Group();
  scene.add(mesh);
  return { scene, animations: [] };
};

/** Loaded kit for `archetypes` that counts how often the controller releases it. */
export const syntheticNpcKit = (
  archetypes: readonly string[],
): { readonly kit: AshfoxWorldNpcKit; readonly releases: () => number } => {
  let released = 0;
  const kit: AshfoxWorldNpcKit = {
    vehicles: new Map(
      archetypes.filter(isWorldVehicleModel).map((id) => {
        const scene = new THREE.Group();
        for (const emissiveMap of [null, new THREE.Texture()])
          scene.add(
            new THREE.Mesh(
              new THREE.BoxGeometry(),
              new THREE.MeshStandardMaterial({ map: new THREE.Texture(), emissiveMap }),
            ),
          );
        return [id, { scene, animations: [] }];
      }),
    ),
    archetypes: new Map(
      archetypes
        .filter((id) => !isWorldVehicleModel(id))
        .map((a) => {
          const base = npcCrowdMeta();
          const crowd: AshfoxCrowdMeta = {
            ...base,
            clips: {
              ...base.clips,
              peck: base.clips.idle!,
              graze: base.clips.idle!,
              flap: base.clips.walk!,
              glide: base.clips.idle!,
            },
            texture: worldNpcFile(a, 'bat'),
          };
          const batWords = new Uint16Array(crowd.width * crowd.height * 4);
          return [a, { template: syntheticNpcTemplate(), crowd, batWords }];
        }),
    ),
    release: () => {
      released += 1;
    },
  };
  return { kit, releases: () => released };
};

/** Serves synthetic `npcs/` sidecars; `drop` names manifest-relative paths that 404. */
export const syntheticNpcLoader = (
  drop: ReadonlySet<string> = new Set(),
): { readonly loader: AshfoxWorldNpcLoader; readonly held: () => number } => {
  let held = 0;
  const bytes = (path: string): ArrayBuffer | string | undefined => {
    const archetype = path.replace(/^npcs\//, '').replace(/\..*$/, '');
    if (drop.has(path)) return undefined;
    if (path === worldNpcFile(archetype, 'batMeta')) return JSON.stringify(npcCrowdMeta());
    if (path === worldNpcFile(archetype, 'bat')) return new ArrayBuffer(3 * 8 * 8);
    return undefined;
  };
  const loader: AshfoxWorldNpcLoader = {
    resolve: (path) => path,
    fetchFn: async (input) => {
      const body = bytes(String(input));
      return body === undefined ? new Response(null, { status: 404 }) : new Response(body);
    },
    acquire: async () => {
      held += 1;
      return syntheticNpcTemplate();
    },
    release: () => {
      held -= 1;
    },
  };
  return { loader, held: () => held };
};

/** Real production GLB primitives and BAT bytes. Node substitutes only image decoding. */
export const realNpcLoader = async (
  archetypes: readonly string[],
): Promise<AshfoxWorldNpcLoader> => {
  const people = archetypes.filter((id) => id.startsWith('npc_'));
  const other = archetypes.filter((id) => !people.includes(id));
  const products = other.length ? [...compileTestModels(other).values()] : [];
  for (const person of people) {
    const { cfg, files } = hamletActor(person);
    const compiled = compileDirectoryWorkspace(cfg, files, loadStdLibsCached());
    assert.ok(compiled.ok, compiled.ok ? '' : JSON.stringify(compiled.diagnostics));
    for (const product of compiled.products) if (product.kind === 'model') products.push(product);
  }
  const files = new Map<string, Uint8Array>();
  for (const product of products) {
    const name = product.entry.entryName;
    const delivered = await deliverProductTarget({ name, format: 'glb' }, product, {
      buildKey: 'real-npc-test',
    });
    for (const f of delivered.files) files.set(`npcs/${f.path}`, f.bytes);
  }
  return npcSidecarLoader(files);
};

export const npcSidecarLoader = (files: ReadonlyMap<string, Uint8Array>): AshfoxWorldNpcLoader => {
  const decoder = (
    MeshoptModule as { MeshoptDecoder?: Parameters<GLTFLoader['setMeshoptDecoder']>[0] }
  ).MeshoptDecoder;
  const loader = new GLTFLoader().setMeshoptDecoder(decoder ?? null);
  // Keep every glTF texture identity distinct (only texels are stubbed), so cutout partitions are real.
  loader.register(() => ({
    name: 'npc_image_decode_stub',
    loadTexture: () => Promise.resolve(new THREE.Texture()),
  }));
  const bytes = (url: string) => new Uint8Array(files.get(url)!);
  return {
    resolve: (url) => url,
    fetchFn: async (input) => new Response(bytes(String(input))),
    acquire: async (url) => {
      const gltf = await loader.parseAsync(bytes(url).buffer, '');
      prepareAshfoxTemplate(gltf.scene);
      return { scene: gltf.scene, animations: gltf.animations };
    },
    release: (template) => disposeGlbTree(template.scene),
  };
};

export const realNpcKit = async (
  models: readonly WorldModelBinding[],
): Promise<AshfoxWorldNpcKit> =>
  loadWorldNpcKit(models, await realNpcLoader(models.map((m) => m.id)));

/** Count the visible Three draw ranges, not crowd handles or hidden material slots. */
export const drawCallsOf = (group: THREE.Object3D): number => {
  let calls = 0;
  group.traverseVisible((obj) => {
    if (!(obj instanceof THREE.InstancedMesh) || obj.count === 0) return;
    calls += Array.isArray(obj.material)
      ? obj.geometry.groups.filter(
          (g: { count: number; materialIndex?: number }) =>
            g.count > 0 && obj.material[g.materialIndex!]?.visible,
        ).length
      : Number(obj.material.visible);
  });
  return calls;
};
