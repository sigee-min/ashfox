import { LIVE_QUADS, type BlockPlacement } from '../../../../spec/gameplay/edits';
import {
  checkRegionalDesign,
  regionalChunkKey,
  regionalTileKey,
  type RegionalHeader,
  type RegionalRevision,
  type RegionalTileRecord,
} from '../../../../spec/regionalIndex';
import { readSpatial } from '../../../../spec/spatial';
import {
  activeDesigns,
  verifiedRegionalFile,
  regionalPlacements,
  regionalSections,
  type RegionalSource,
} from '../../regionalSource';
import { matchesBlockRevision } from './index';

const placementLayout = ({ pivot, leaves, interior }: RegionalHeader['archetypes'][number]) =>
  JSON.stringify([
    pivot,
    leaves,
    interior?.props,
    interior?.origin,
    interior?.rooms.map(({ id, clear, slab }) => [id, clear, slab]),
  ]);

type BlockBytes = Uint8Array<ArrayBuffer>;

type LivePart = {
  role: 'exterior' | 'interior';
  m: number;
  p: number;
  count: number;
  removed: number[];
  indices: number;
  vertices: number;
  layout: string[];
};

const liveWidths: Record<string, number> = {
  POSITION: 3,
  NORMAL: 3,
  TANGENT: 4,
  TEXCOORD_0: 2,
  COLOR_0: 4,
  _POM_BOUNDS: 4,
  _SKY_EDGE: 4,
  _LIGHT_ST: 4,
  TEXCOORD_1: 2,
  JOINTS_0: 4,
  WEIGHTS_0: 4,
};
const quadCount = (value: number) =>
  Number.isSafeInteger(value) && value >= 0 && value <= 0xffffffff;

function livePart(run: LivePart, bytes: BlockBytes, at: number) {
  const { count, indices, vertices, layout, removed } = run;
  const offsets = new Map<string, number>();
  let stride = 0;
  for (const key of layout) {
    offsets.set(key, stride);
    stride += liveWidths[key]!;
  }
  if (
    ![run.m, run.p, count, indices, vertices, stride].every(quadCount) ||
    !count ||
    count % 3 ||
    indices % 6 ||
    layout[0] !== 'POSITION' ||
    layout[1] !== 'NORMAL' ||
    new Set(layout).size !== layout.length ||
    vertices % stride ||
    vertices > indices * stride ||
    removed.length % 2 ||
    !['interior', 'exterior'].includes(run.role)
  )
    throw new Error('Invalid live geometry counts');
  let end = 0;
  for (let i = 0; i < removed.length; i += 2) {
    const start = removed[i]!,
      length = removed[i + 1]!;
    if (
      !quadCount(start) ||
      !quadCount(length) ||
      !length ||
      start % 3 ||
      length % 3 ||
      start < end ||
      start + length > count
    )
      throw new Error('Invalid live removal');
    end = start + length;
  }
  const index = new Uint32Array(bytes.buffer, at, indices);
  const data = new Float32Array(bytes.buffer, at + 4 * indices, vertices);
  if (index.some((v) => v >= vertices / stride) || !data.every(Number.isFinite))
    throw new Error('Invalid live vertex');
  return { ...run, offsets, stride, index, data };
}

type LiveDesign = RegionalHeader['archetypes'][number];
export const livePlacements = new WeakMap<
  LiveDesign,
  { source: number; path: string; parts: ReturnType<typeof livePart>[] }
>();

async function readLive(change: BlockPlacement, original: LiveDesign, bytes: BlockBytes) {
  const { source, slot, ticket, design } = change;
  const ref = design.files.at(-1)!;
  const path = LIVE_QUADS + '/' + ticket.revision + '/' + slot;
  if (
    ref.role !== LIVE_QUADS ||
    ref.path !== path ||
    ref.bytes !== bytes.length ||
    bytes.length % 4
  )
    throw new Error('Missing live geometry');
  await verifiedRegionalFile(bytes, ref.sha256, path);
  const size = new DataView(bytes.buffer).getUint32(0, true);
  const header = JSON.parse(
    new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(4, 4 + size)),
  ) as RegionalRevision & {
    placement: string;
    commandId: string;
    base: number;
    slot: number;
    design: string;
    bounds: LiveDesign['bounds'];
    runs: LivePart[];
  };
  if (
    !matchesBlockRevision(header, ticket) ||
    header.base !== ticket.revision - 1 ||
    header.slot !== slot ||
    header.placement !== change.placement ||
    header.commandId !== change.commandId ||
    JSON.stringify(header.bounds) !== JSON.stringify(design.bounds) ||
    !Array.isArray(header.runs)
  )
    throw new Error('Stale live geometry');
  const { min, max } = header.bounds;
  if (
    min.length !== 3 ||
    max.length !== 3 ||
    !min.every((v, i) => Number.isFinite(v) && Number.isFinite(max[i]) && v <= max[i]!)
  )
    throw new Error('Invalid live bounds');
  await verifiedRegionalFile(
    new TextEncoder().encode(original.files.map((f) => f.sha256).join()),
    header.design,
    path,
  );
  let at = 4 + Math.ceil(size / 4) * 4;
  const keys = new Set<string>();
  const parts = header.runs.map((run) => {
    const key = [run.role, run.m, run.p].join();
    if (keys.has(key)) throw new Error('Repeated live mesh');
    keys.add(key);
    const part = livePart(run, bytes, at);
    at += part.index.byteLength + part.data.byteLength;
    return part;
  });
  if (at !== bytes.length) throw new Error('Invalid live payload');
  const clean = { ...design, files: design.files.slice(0, -1) };
  livePlacements.set(clean, { source, path, parts });
  return clean;
}

/** Only the inactive slot of a placement can be staged. Keep payloads pinned
 * through eviction and reload, dropping the old slot on the next commit. */
export class BlockCatalog {
  readonly files = new Map<string, BlockBytes>();
  readonly active = new Map<string, number>();
  private readonly base: number;
  constructor(header: RegionalHeader, previous?: BlockCatalog) {
    this.base = previous?.base ?? header.archetypes.length;
    if (previous) {
      this.active = new Map(previous.active);
      this.files = new Map(previous.files);
    }
  }

  private async install(
    kinds: RegionalHeader['archetypes'][number][],
    change: BlockPlacement,
    ticket: RegionalRevision,
    commandId: string,
  ) {
    const { source, slot, placement, design, files } = change;
    const original = kinds[source];
    if (
      !matchesBlockRevision(change.ticket, ticket) ||
      change.commandId !== commandId ||
      !placement ||
      !original?.interior ||
      source >= this.base ||
      original.id !== design.id ||
      placementLayout(original) !== placementLayout(design) ||
      !Number.isSafeInteger(slot) ||
      slot < this.base ||
      slot > kinds.length ||
      !design.interior ||
      design.files.length !== files.length ||
      design.batch ||
      design.behaviour
    )
      throw new Error('Invalid placement identity');
    const old = this.active.get(placement);
    if (old !== undefined) {
      for (const f of kinds[old]!.files) this.files.delete(f.path);
      this.files.delete(livePlacements.get(kinds[old]!)!.path);
    }
    const raw = new Uint8Array(files.at(-1)!);
    const clean = await readLive(change, original, raw);
    this.files.set(design.files.at(-1)!.path, raw);
    const roles = new Set(['spatial.json', 'exterior.glb']);
    if (design.interior.shell) roles.add('interior.glb');
    for (const [i, file] of clean.files.entries()) {
      const bytes = new Uint8Array(files[i]!);
      if (!roles.delete(file.role)) throw new Error('Unexpected placement file');
      if (!bytes.length && original.files.some((f) => JSON.stringify(f) === JSON.stringify(file)))
        continue;
      if (
        file.role !== 'spatial.json' ||
        file.path !== 'edits/' + ticket.revision + '/' + slot + '/' + file.role ||
        file.bytes !== bytes.length
      )
        throw new Error('Invalid placement file');
      await verifiedRegionalFile(bytes, file.sha256, file.path);
      readSpatial(bytes);
      this.files.set(file.path, bytes);
    }
    if (roles.size) throw new Error('Missing placement dependency');
    this.active.set(placement, slot);
    kinds[slot] = clean;
  }

  async stage(
    source: RegionalSource,
    ticket: RegionalRevision,
    commandId: string,
    changes: readonly BlockPlacement[],
    records: readonly RegionalTileRecord[],
    packs: ReadonlyMap<string, BlockBytes>,
    limit: number,
    signal: AbortSignal,
  ) {
    const { header, tiles } = source.index;
    const next = new BlockCatalog(header, this);
    const kinds = [...header.archetypes];
    const occupied = new Set(this.active.values());
    const planned = new Map<string, BlockPlacement>();
    for (const change of changes) {
      if (occupied.has(change.slot) || planned.has(change.placement))
        throw new Error('Reused placement slot');
      occupied.add(change.slot);
      planned.set(change.placement, change);
      await next.install(kinds, change, ticket, commandId);
    }
    let bytes = 0;
    for (const file of next.files.values()) bytes += file.length;
    for (const pack of packs.values()) bytes += pack.length;
    if (bytes > limit) throw new Error('Regional edit exceeds resident budget');
    const stagedHeader = { ...header, archetypes: kinds };
    if (kinds.length - this.base > next.active.size * 2) throw new Error('Too many edit slots');
    for (const { slot } of changes) checkRegionalDesign(stagedHeader, kinds[slot]!, true);
    const replacements = new Map(records.map((t) => [regionalTileKey(t.level, t.x, t.z), t]));
    activeDesigns.set(stagedHeader, next.active);
    const staged: RegionalSource = {
      ...source,
      index: { header: stagedHeader, tiles: new Map([...tiles, ...replacements]) },
      file: async (ref, scope) => next.files.get(ref.path) ?? source.file(ref, scope),
      sections: async (tile, names, scope) => {
        const bytes = packs.get(ticket.world + '/' + regionalTileKey(tile.level, tile.x, tile.z));
        return bytes ? regionalSections(tile, bytes, names) : source.sections(tile, names, scope);
      },
    };
    const owners = await this.verify(source, replacements, planned, signal);
    return {
      staged,
      next,
      owners,
      records: records.filter((t) => owners.has(t) || packs.has(regionalChunkKey(ticket.world, t))),
    };
  }
  private async verify(
    source: RegionalSource,
    replacements: ReadonlyMap<string, RegionalTileRecord>,
    planned: ReadonlyMap<string, BlockPlacement>,
    signal: AbortSignal,
  ) {
    const { tiles } = source.index;
    const found = new Set<string>();
    const owners = new Set<RegionalTileRecord>();
    for (const [key, tile] of replacements) {
      const old = tiles.get(key);
      if (
        !old ||
        tile.placements !== old.placements ||
        tile.sections.placements?.sha256 !== old.sections.placements?.sha256
      )
        throw new Error('Changed placement list');
      if (!planned.size || !tile.placements) continue;
      for (const p of await regionalPlacements(source, old, signal)) {
        const change = planned.get(p.id);
        if (!change) continue;
        const prior = this.active.get(p.id);
        const authored =
          prior === undefined
            ? p.archetype
            : livePlacements.get(source.index.header.archetypes[prior]!)!.source;
        if (authored !== change.source) throw new Error('Mismatched placement');
        found.add(tile.level + '/' + p.id);
        owners.add(tile);
      }
    }
    // Each placement has a single owner at every level, including the root.
    if (found.size !== planned.size * (source.index.header.rootLevel + 1))
      throw new Error('Missing placement owner');
    return owners;
  }
}
