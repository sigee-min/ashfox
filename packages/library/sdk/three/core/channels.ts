import * as THREE from 'three';
import { CHANNEL_ENTRY_ATTRIBUTE, channelTones, type ChannelLayout } from '../../spec/channels';
import type { ThreeGltfLoaderPlugin, ThreeGltfParser } from './adapter';
import type { AshfoxColors } from './types';

/** The row texture of one loaded model: row 0 the defaults, one row per coloured instance. */
export class ChannelRows {
  readonly uniform: { value: THREE.DataTexture };
  private readonly width: number;
  private capacity = 4;
  /** A texture not yet on the GPU takes every row with its first upload, so no ranges. */
  private readonly uploaded = new WeakSet<THREE.Texture>();
  private readonly free = [3, 2, 1];

  constructor(readonly layout: ChannelLayout) {
    this.width = 1 + 5 * layout.channels.length;
    this.uniform = { value: this.texture(new Uint8Array(this.width * this.capacity * 4)) };
    this.write(0, new Map());
  }

  private texture(data: Uint8Array): THREE.DataTexture {
    const texture = new THREE.DataTexture(data, this.width, data.length / 4 / this.width);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.onUpdate = () => this.uploaded.add(texture);
    texture.needsUpdate = true;
    return texture;
  }

  claim(): number {
    if (!this.free.length) {
      const old = this.uniform.value;
      const data = new Uint8Array(this.width * this.capacity * 2 * 4);
      data.set(old.image.data as Uint8Array);
      for (let row = this.capacity * 2 - 1; row >= this.capacity; row -= 1) this.free.push(row);
      this.capacity *= 2;
      // The grown texture is filled before the shaders change over to it.
      this.uniform.value = this.texture(data);
      old.dispose();
    }
    return this.free.pop()!;
  }

  release(row: number): void {
    this.free.push(row);
  }

  /** Uploads the one row. */
  write(row: number, values: ReadonlyMap<string, string>): void {
    const texture = this.uniform.value;
    const data = texture.image.data as Uint8Array;
    const hexes = this.layout.channels.flatMap(({ name, tones }) =>
      channelTones(tones, values.get(name) ?? tones[2]!),
    );
    const at = row * this.width * 4;
    ['#000000', ...hexes].forEach((hex, entry) => {
      const value = Number.parseInt(hex.slice(1), 16);
      data.set([value >> 16, (value >> 8) & 255, value & 255, 255], at + entry * 4);
    });
    if (this.uploaded.has(texture)) texture.addUpdateRange(at, this.width * 4);
    texture.needsUpdate = true;
  }
}

/** Keyed by geometry, which every clone of a template shares. */
export const channelGeometries: WeakMap<THREE.BufferGeometry, ChannelRows> = new WeakMap();

/** What the template preparation patches into a material of a model with channels. */
export const channelMaterials: WeakMap<
  THREE.Material,
  { rows: ChannelRows['uniform']; index?: THREE.Texture }
> = new WeakMap();

async function loadChannelIndex(
  parser: ThreeGltfParser,
  bound: { index: number; size: readonly [number, number] },
  revision: string,
): Promise<THREE.Texture> {
  const index = (await parser.getDependency('texture', bound.index)) as THREE.Texture;
  const image = index.image as { width: number; height: number };
  if (image.width !== bound.size[0] || image.height !== bound.size[1])
    throw new Error(
      `Channel index is ${image.width}x${image.height}; layout ${revision} names ${bound.size.join('x')}`,
    );
  // Ids are data: never filtered, never decoded.
  index.colorSpace = THREE.NoColorSpace;
  index.magFilter = index.minFilter = THREE.NearestFilter;
  index.generateMipmaps = false;
  return index;
}

/** Binds the colour channels of a glTF model while it loads. */
export function channelPlugin(parser: ThreeGltfParser): ThreeGltfLoaderPlugin {
  return {
    name: 'ASHFOX_channels',
    async afterRoot(result: { scene: THREE.Object3D }) {
      const layout = (parser.json as { extras?: { ashfox?: { channels?: ChannelLayout } } }).extras
        ?.ashfox?.channels;
      if (!layout) return;
      const rows = new ChannelRows(layout);
      const attribute = CHANNEL_ENTRY_ATTRIBUTE.toLowerCase();
      const materials = new Map<THREE.Material, Promise<void>>();
      result.scene.traverse((node) => {
        const mesh = node as THREE.Mesh;
        if (!mesh.isMesh) return;
        const material = mesh.material as THREE.Material;
        const bound = material.userData.ashfoxChannels as
          { index: number; size: readonly [number, number] } | undefined;
        if (!bound && !mesh.geometry.attributes[attribute]) return;
        channelGeometries.set(mesh.geometry, rows);
        if (materials.has(material)) return;
        materials.set(
          material,
          (async () => {
            const index = bound && (await loadChannelIndex(parser, bound, layout.revision));
            channelMaterials.set(material, { rows: rows.uniform, index });
            material.addEventListener('dispose', () => {
              index?.dispose();
              rows.uniform.value.dispose();
            });
          })(),
        );
      });
      await Promise.all(materials.values());
    },
  };
}

/** One model in one instance: its rows and where to tell its meshes which one to read. */
export interface ChannelTarget {
  readonly rows: ChannelRows;
  assign(row: number): void;
}

/** The colours of one instance. A name reaches every model of the instance that has it. */
export class ChannelColors implements AshfoxColors {
  readonly values = new Map<string, string>();
  private readonly held = new Map<ChannelRows, number>();

  constructor(private readonly targets: () => readonly ChannelTarget[]) {}

  get names(): readonly string[] {
    return [
      ...new Set(this.targets().flatMap((t) => t.rows.layout.channels.map((c) => c.name))),
    ].sort();
  }

  /** The whole update is checked before anything changes. */
  set(update: Readonly<Record<string, string>>): void {
    const names = this.names;
    const entries = Object.entries(update);
    for (const [name, value] of entries) {
      if (!names.includes(name)) throw new Error(`No colour channel is named ${name}`);
      if (!/^#[0-9a-f]{6}$/i.test(value)) throw new Error(`${value} is not a #rrggbb colour`);
    }
    for (const [name, value] of entries) this.values.set(name, value.toLowerCase());
    this.refresh();
  }

  reset(): void {
    this.values.clear();
    this.refresh();
  }

  /** Writes the rows of the models now attached and releases the rows of the others. */
  refresh(): void {
    const targets = this.targets();
    const live = new Set<ChannelRows>();
    for (const { rows, assign } of targets) {
      let row = this.held.get(rows) ?? 0;
      if (!live.has(rows) && rows.layout.channels.some((c) => this.values.has(c.name))) {
        row ||= rows.claim();
        this.held.set(rows, row);
        rows.write(row, this.values);
        live.add(rows);
      }
      // A piece this instance never coloured keeps what it has.
      if (live.has(rows)) assign(row);
      else if (this.held.has(rows)) assign(0);
    }
    for (const [rows, row] of this.held) {
      if (live.has(rows)) continue;
      rows.release(row);
      this.held.delete(rows);
    }
  }

  dispose(): void {
    for (const [rows, row] of this.held) rows.release(row);
    this.held.clear();
  }
}

/** The meshes of one actor, its attached pieces among them. */
export function channelTargets(root: THREE.Object3D): ChannelTarget[] {
  const targets: ChannelTarget[] = [];
  root.traverse((node) => {
    const rows = node instanceof THREE.Mesh && channelGeometries.get(node.geometry);
    if (rows) targets.push({ rows, assign: (row) => (node.userData.ashfoxRow = row) });
  });
  return targets;
}
