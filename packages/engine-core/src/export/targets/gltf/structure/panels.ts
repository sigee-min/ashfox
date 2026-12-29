import { cellIndices, readCell } from '../../../../compiler/structure/bricks';
import {
  cacheBlockState,
  tileForBoxFace,
  writeSpecBoxUv,
} from '../../../../compiler/structure/mesh/atlasTiles';
import {
  buildStructureTileTextures,
  structureTileTextureId,
} from '../../../../compiler/structure/mesh/atlasSheet';
import {
  BatchStore,
  finalizeBatchDraft,
  pushQuad,
} from '../../../../compiler/structure/mesh/batch';
import {
  trapdoorPivot,
  shapeBoxSpecs,
  DOOR_LEAF_CENTER,
} from '../../../../compiler/structure/mesh/subvoxel';
import type { LocalBoxSpec } from '../../../../compiler/structure/mesh/shapes';
import {
  northForwardInstanceYaw,
  resolveStructureLayerMaterial,
  structureFrameOffset,
  DIRS6,
} from '../../../../compiler/structure/spatial';
import {
  resolveTrimProfileAt,
  resolveStructureTrimProfile,
} from '../../../../compiler/structure/trim/context';
import type { BatchLayer, RegionalStructure } from '../../../../compiler/structure/contract';
import { add3, sub3, scale3 } from '../../../../math/vec3';
import type { Vec3 } from '../../../../model/identity';
import type { ModelColliderSet } from '../../../../model/collider';
import type { CompiledModel } from '../../../../model/compiled';
import { stateKey } from '../../../../project/structure/block';
import { sha256Digest } from '../../../../provenance/digest';
import { compileQuantizedGltfPrimitive } from '../mesh/primitive';
import { computePositionsBounds, GltfBinaryWriter } from '../mesh/binary';
import { finalizeGlbSync } from '../mesh/glb';
import { buildGltfMaterial } from '../material/material';
import { encodeAtlasPng } from '../material/atlasPack';
import type { GltfImage, GltfMaterial } from '../contract';

type States = NonNullable<CompiledModel['states']>;
type PanelBox = Omit<LocalBoxSpec, 'layer'> & { layer: BatchLayer };
type Shape = {
  pivot: Vec3;
  boxes: readonly PanelBox[];
  proxy: Pick<LocalBoxSpec, 'from' | 'to'>;
  motion: States['parts'][number]['motion'];
  travel: number;
  partition?: boolean;
};
const joint = 'panel';
function poses({ motion, travel, partition }: Shape): States {
  const values = partition
    ? [0, travel, ...Array.from({ length: 10 }, (_, i) => i + 1)]
    : [0, travel];
  return {
    initial: 0,
    parts: [{ joint, motion }],
    poses: values.map((v, code) => ({
      name: ['closed', 'open'][code] ?? 'held_' + v,
      code,
      values: [v],
    })),
    transitions: values.flatMap((v, from) =>
      values.flatMap((t, to) =>
        from === to ? [] : [{ from, to, duration: 0.25 * Math.abs((t - v) / travel), cues: [] }],
      ),
    ),
  };
}

function panelMaterial(
  writer: GltfBinaryWriter,
  images: GltfImage[],
  product: RegionalStructure,
  batch: ReturnType<typeof finalizeBatchDraft>,
) {
  const { layer, textureId } = batch;
  const texture = buildStructureTileTextures(
    [{ layer, tileId: textureId }],
    product,
    product.blockSettings,
  )[structureTileTextureId(layer, textureId)]!;
  const policy = resolveStructureLayerMaterial(layer, texture);
  function image(width: number, height: number, data: ArrayLike<number>) {
    const bufferView = writer.addBufferView(encodeAtlasPng(width, height, Uint8Array.from(data)));
    return images.push({ mimeType: 'image/png', bufferView }) - 1;
  }
  if (policy.color) {
    const material = buildGltfMaterial(policy, textureId, { base: 0 });
    material.pbrMetallicRoughness.baseColorTexture = {
      index: image(4, 4, new Uint8Array(4 * 4 * 4).fill(255)),
    };
    return material;
  }
  const { baseColor, metallicRoughness, normal } = texture.pbr!;
  const map = (r: typeof baseColor) => image(r!.width, r!.height, r!.rgba);
  return buildGltfMaterial(policy, textureId, {
    base: map(baseColor),
    mr: map(metallicRoughness),
    normal: map(normal),
  });
}

const center: Vec3 = [8, 0, 8];
const metres = (point: Vec3, origin: Vec3) => scale3(sub3(point, origin), 1 / 16);
export type PanelModel = { bytes: Uint8Array; colliders: ModelColliderSet };
function encodePanel(product: RegionalStructure, id: string, shape: Shape): PanelModel {
  const { pivot, boxes, proxy } = shape;
  const batches = new BatchStore(),
    uv: number[] = [],
    white = Array(12).fill(1);
  for (const b of boxes)
    for (const dir of DIRS6) {
      writeSpecBoxUv(dir, { from: b.from, to: b.to }, uv);
      pushQuad(
        batches.get(b.layer, b.tileOverride!),
        dir,
        metres(b.from, pivot),
        metres(b.to, pivot),
        uv,
        white,
        false,
      );
    }
  const writer = new GltfBinaryWriter();
  const materials: GltfMaterial[] = [],
    images: GltfImage[] = [];
  const parts = [...batches.values()].map((draft) => ({
    ...finalizeBatchDraft(draft),
    textureId: draft.tileId,
  }));
  const bounds = computePositionsBounds(parts.map((b) => b.positions));
  const primitives = parts.map((b) => {
    const material = materials.push(panelMaterial(writer, images, product, b)) - 1;
    return compileQuantizedGltfPrimitive(
      writer,
      b.positions,
      b.normals,
      b.uvs,
      b.indices,
      bounds,
      () => material,
      undefined,
      () => !!materials[material]?.normalTexture,
    );
  });
  const colliders: ModelColliderSet = {
    profile: 'block',
    aabb: { min: metres(proxy.from, center), max: metres(proxy.to, center) },
    colliders: [
      { shape: 'box', bone: joint, min: metres(proxy.from, pivot), max: metres(proxy.to, pivot) },
    ],
  };
  const bytes = finalizeGlbSync(
    writer.assembleDocument({
      name: id,
      rootNodes: [0],
      nodes: [
        {
          name: joint,
          children: [1],
          translation: [...metres(pivot, center)],
          extras: { ashfoxId: joint, ashfoxCastShadow: true },
        },
        { mesh: 0, translation: [...bounds.center], scale: [...bounds.halfExtent] },
      ],
      meshes: [{ primitives }],
      images,
      materials,
      textures: images.map((_, source) => ({ source, sampler: 0 })),
      samplers: [{ wrapS: 10497, wrapT: 10497, magFilter: 9728, minFilter: 9986 }],
      extras: { ashfox: { states: poses(shape) } },
    }),
  );
  return { bytes, colliders };
}

function doorPanel(
  grid: RegionalStructure['grid'],
  i: number,
  trim: ReturnType<typeof resolveStructureTrimProfile>,
  place: Place,
) {
  const [w, , d] = grid.size;
  const s = grid.states[readCell(grid.voxels, i)]!;
  const desc = s.descriptor;
  const lid = desc.shape === 'trapdoor';
  const cell: Vec3 = [i % w, Math.floor(i / (w * d)), Math.floor(i / w) % d];
  const { parsed, facing } = cacheBlockState(s);
  const p = parsed.properties,
    top = p.half === 'top',
    right = p.hinge === 'right';
  const slide = !lid && grid.slidingDoors?.has(i);
  const motion = lid ? 'hinge_x' : slide ? 'slide_x' : 'hinge_y';
  const tile = lid
    ? desc.side
    : (desc.doorParts!.trim ?? resolveTrimProfileAt(grid, ...cell, trim).mullion_tile);
  const key = stateKey({
    block: s.block,
    properties: {
      half: p.half ?? (lid ? 'bottom' : 'lower'),
      hinge: right ? 'right' : 'left',
      motion,
      trim: tile,
    },
  });
  const id = 'panel.' + sha256Digest(key).slice(-64);
  const raw = shapeBoxSpecs(
    { ...desc, doorOpen: false },
    { ...parsed, properties: { ...p, open: 'false' } },
    'north',
    false,
    tile,
  );
  const boxes = raw.map((b) => ({
    ...b,
    tileOverride: tileForBoxFace(desc, b, 'north', { axis: 'y', facing: 'north' }),
    layer: b.layer ?? desc.layer,
  }));
  const proxy: LocalBoxSpec = lid
    ? boxes[0]!
    : { from: [0, 0, DOOR_LEAF_CENTER - 1.5], to: [16, 16, DOOR_LEAF_CENTER + 1.5] };
  place(id, cell, northForwardInstanceYaw(facing), Number(p.open === 'true'), {
    boxes,
    proxy,
    motion,
    pivot: lid ? trapdoorPivot('north', top) : [right ? 14.5 : 1.5, 0, DOOR_LEAF_CENTER],
    travel: (lid ? top : right) ? (slide ? -16 : -90) : slide ? 16 : 90,
  });
}

type Place = (source: string, cell: Vec3, rotation: number, state: number, shape: Shape) => void;
export function panelBlocks(product: RegionalStructure) {
  const { grid } = product;
  const offset = structureFrameOffset(grid);
  const trim = resolveStructureTrimProfile(grid);
  const definitions = new Map<string, () => PanelModel>();
  const cells: { source: string; position: Vec3; rotation: number; state: number }[] = [];
  function place(source: string, cell: Vec3, rotation: number, state: number, shape: Shape) {
    if (!definitions.has(source))
      definitions.set(source, () => encodePanel(product, source, shape));
    cells.push({ source, position: add3(offset, add3(cell, [0.5, 0, 0.5])), rotation, state });
  }
  for (const i of cellIndices(grid.voxels, 1)) {
    const s = grid.states[readCell(grid.voxels, i)]!;
    const desc = s.descriptor;
    const lid = desc.shape === 'trapdoor';
    if ((!lid && desc.shape !== 'door') || grid.customTags.has(i)) continue;
    doorPanel(grid, i, trim, place);
  }
  for (const room of grid.interiors ?? [])
    for (const b of room.ir.boxes) {
      if (!b.panel) continue;
      const { profile, cell, axis, travel, state } = b.panel;
      const local = ([x, y, z]: Vec3): Vec3 =>
        axis === 'x' ? [x - state, y, z] : [z - state, y, 16 - x];
      const a = local(sub3(b.from_16, scale3(cell, 16))),
        c = local(sub3(b.to_16, scale3(cell, 16)));
      const box: PanelBox = {
        from: [a[0], a[1], Math.min(a[2], c[2])],
        to: [c[0], c[1], Math.max(a[2], c[2])],
        tileOverride: b.tile_id,
        layer: b.layer,
      };
      const id = 'panel.' + sha256Digest(JSON.stringify([profile, box, travel])).slice(-64);
      place(id, cell, axis === 'x' ? 0 : 270, state ? state + 1 : 0, {
        boxes: [box],
        proxy: box,
        motion: 'slide_x',
        pivot: center,
        travel: travel * 16,
        partition: true,
      });
    }
  return { definitions, cells };
}
