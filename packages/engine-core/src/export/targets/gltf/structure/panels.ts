import { PANEL_JOINT as joint } from '../../../../compiler/structure/panels';
import { readCell } from '../../../../compiler/structure/bricks';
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
import { shapeBoxSpecs, DOOR_LEAF_CENTER } from '../../../../compiler/structure/mesh/subvoxel';
import type { LocalBoxSpec } from '../../../../compiler/structure/mesh/shapes';
import {
  resolveStructureLayerMaterial,
  structureFrameOffset,
  DIRS6,
} from '../../../../compiler/structure/spatial';
import {
  resolveTrimProfileAt,
  resolveStructureTrimProfile,
} from '../../../../compiler/structure/trim/context';
import type {
  BatchLayer,
  RegionalStructure,
  StructurePanel,
} from '../../../../compiler/structure/contract';
import { add3, sub3, scale3 } from '../../../../math/vec3';
import type { Vec3 } from '../../../../model/identity';
import { partBounds, type ModelColliderSet } from '../../../../model/collider';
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
type Shape = Pick<StructurePanel, 'pivot' | 'motion' | 'travel'> & {
  boxes: readonly PanelBox[];
  proxies: readonly Pick<LocalBoxSpec, 'from' | 'to'>[];
  held?: number;
};
function poses({ motion, travel, held }: Shape): States {
  const values = held === undefined ? [0, travel] : [0, travel, held];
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
  const { pivot, boxes, proxies } = shape;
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
    aabb: partBounds(proxies.flatMap(({ from, to }) => [metres(from, center), metres(to, center)])),
    colliders: proxies.map(({ from, to }) => ({
      shape: 'box',
      bone: joint,
      min: metres(from, pivot),
      max: metres(to, pivot),
    })),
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
  panel: StructurePanel,
  trim: ReturnType<typeof resolveStructureTrimProfile>,
) {
  const { cell, motion, pivot, travel } = panel;
  const s = grid.states[readCell(grid.voxels, i)]!;
  const desc = s.descriptor;
  const lid = desc.shape === 'trapdoor';
  const { parsed } = cacheBlockState(s);
  const p = parsed.properties;
  const tile = lid
    ? desc.side
    : (desc.doorParts!.trim ?? resolveTrimProfileAt(grid, ...cell, trim).mullion_tile);
  const key = stateKey({
    block: s.block,
    properties: {
      half: p.half ?? (lid ? 'bottom' : 'lower'),
      hinge: p.hinge === 'right' ? 'right' : 'left',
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
  return { id, shape: { boxes, proxies: [proxy], motion, pivot, travel } };
}

export function panelBlocks(product: RegionalStructure) {
  const { grid } = product;
  const offset = structureFrameOffset(grid);
  const trim = resolveStructureTrimProfile(grid);
  const definitions = new Map<string, () => PanelModel>();
  const cells: { source: string; position: Vec3; rotation: number; state: number }[] = [];
  for (const panel of grid.panels ?? []) {
    const { source, cell, rotation, state } = panel;
    const { id, shape } =
      typeof source === 'number'
        ? doorPanel(grid, source, panel, trim)
        : partitionPanel(source, panel);
    if (!definitions.has(id)) definitions.set(id, () => encodePanel(product, id, shape));
    cells.push({ source: id, position: add3(offset, add3(cell, [0.5, 0, 0.5])), rotation, state });
  }
  return { definitions, cells };
}

function partitionPanel(source: Exclude<StructurePanel['source'], number>, panel: StructurePanel) {
  const { profile, axis, offset } = source;
  const { cell, motion, pivot, travel, state } = panel;
  const origin = scale3(cell, 16);
  const local = (point: Vec3): Vec3 => {
    const [x, y, z] = sub3(point, origin);
    return axis === 'x' ? [x - offset, y, z] : [z - offset, y, 16 - x];
  };
  const boxes = source.boxes.map((b): PanelBox => {
    const a = local(b.from_16),
      c = local(b.to_16);
    return {
      from: [a[0], a[1], Math.min(a[2], c[2])],
      to: [c[0], c[1], Math.max(a[2], c[2])],
      tileOverride: b.tile_id,
      layer: b.layer,
    };
  });
  const held = state === 2 ? offset : undefined;
  const id = 'panel.' + sha256Digest(JSON.stringify([profile, boxes, travel, held])).slice(-64);
  return { id, shape: { boxes, proxies: boxes, motion, pivot, travel, held } };
}
