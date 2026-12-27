import type { BlockPlacement } from '../../../../spec/gameplay/edits';
import {
  checkRegionalDesign,
  regionalTileKey,
  type RegionalHeader,
  type RegionalRevision,
  type RegionalTileRecord,
} from '../../../../spec/regionalIndex';
import { readSpatial } from '../../../../spec/spatial';
import {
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
    if (old !== undefined) for (const f of kinds[old]!.files) this.files.delete(f.path);
    const roles = new Set(['spatial.json', 'exterior.glb']);
    if (design.interior.shell) roles.add('interior.glb');
    for (const [i, file] of design.files.entries()) {
      const bytes = new Uint8Array(files[i]!);
      if (!roles.delete(file.role)) throw new Error('Unexpected placement file');
      if (!bytes.length && original.files.some((f) => JSON.stringify(f) === JSON.stringify(file)))
        continue;
      if (
        file.path !== 'edits/' + ticket.revision + '/' + slot + '/' + file.role ||
        file.bytes !== bytes.length
      )
        throw new Error('Invalid placement file');
      await verifiedRegionalFile(bytes, file.sha256, file.path);
      if (file.role === 'spatial.json') readSpatial(bytes);
      this.files.set(file.path, bytes);
    }
    if (roles.size) throw new Error('Missing placement dependency');
    this.active.set(placement, slot);
    kinds[slot] = design;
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
    for (const { design } of changes) checkRegionalDesign(stagedHeader, design, true);
    const replacements = new Map(records.map((t) => [regionalTileKey(t.level, t.x, t.z), t]));
    const staged: RegionalSource = {
      ...source,
      index: { header: stagedHeader, tiles: new Map([...tiles, ...replacements]) },
      file: async (ref, scope) => next.files.get(ref.path) ?? source.file(ref, scope),
      sections: async (tile, names, scope) => {
        const bytes = packs.get(ticket.world + '/' + regionalTileKey(tile.level, tile.x, tile.z));
        return bytes ? regionalSections(tile, bytes, names) : source.sections(tile, names, scope);
      },
    };
    await this.verify(source, staged, replacements, planned, signal);
    return { staged, next };
  }
  private async verify(
    source: RegionalSource,
    staged: RegionalSource,
    replacements: ReadonlyMap<string, RegionalTileRecord>,
    planned: ReadonlyMap<string, BlockPlacement>,
    signal: AbortSignal,
  ) {
    const { tiles } = source.index;
    const found = new Set<string>();
    for (const [key, tile] of replacements) {
      const old = tiles.get(key);
      if (!old) throw new Error('Missing original tile');
      if (!old.placements && !tile.placements) continue;
      const before = await regionalPlacements(source, old, signal);
      const after = await regionalPlacements(staged, tile, signal);
      if (before.length !== after.length) throw new Error('Changed placement count');
      for (const [i, p] of after.entries()) {
        const b = before[i]!,
          change = planned.get(p.id);
        if (
          p.id !== b.id ||
          p.x !== b.x ||
          p.z !== b.z ||
          p.y !== b.y ||
          p.turn !== b.turn ||
          p.archetype !== (change?.slot ?? b.archetype) ||
          (change && b.archetype !== (this.active.get(p.id) ?? change.source))
        )
          throw new Error('Mismatched placement');
        if (change) found.add(tile.level + '/' + p.id);
      }
    }
    // Each placement has a single owner at every level, including the root.
    if (found.size !== planned.size * (source.index.header.rootLevel + 1))
      throw new Error('Missing placement owner');
  }
}
