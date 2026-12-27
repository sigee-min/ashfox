import type {
  BlockCommand,
  BlockPlacement,
} from '../../../../../../../library/sdk/spec/gameplay/edits';
import type {
  RegionalHeader,
  RegionalArchetype,
  RegionalPlacement,
} from '../../../../../../../library/sdk/spec/regionalIndex';
import type { CompiledObject } from '../../../../../compiler/directory/regionalWorld';
import { rebuildStructure } from '../../../../../compiler/structure/edits';
import { collectStructureLights } from '../../../../../compiler/structure/mesh/lighting';
import { spatialGrid, spatialVolumes } from '../../../../../compiler/structure/meta/spatial';
import {
  describeBlockState,
  resolveStructureCatalog,
} from '../../../../../compiler/structure/tiles';
import { bindSources } from '../../ownership';
import { editGeometry } from '../../structure/structureArchetype';
import type { archetypeArray } from './arrays';
import { turned } from './columns';
import { fromPivot, gridLights } from './designs';
import { liveQuads } from './quads';
import { fileRef, jsonLine } from './pack';
import type { RegionalSurfaces } from './types';

/** Source-side data retained by the host, never written into the regional index. */
export interface EditablePlacement {
  readonly header: RegionalHeader;
  readonly placement: RegionalPlacement;
  /** One unpublished slot in the in-memory archetype table. */
  readonly slot: number;
  readonly source: Extract<CompiledObject, { kind: 'structure' }>;
  readonly records: RegionalSurfaces['records'];
  readonly layersFor: ReturnType<typeof archetypeArray>['layersFor'];
  readonly committed: ReadonlyMap<number, number>;
}

/** Rebuild one instance from its authored product and last committed sparse patch.
 * Pass only the cells belonging to this placement, in absolute block units. */
export async function compileBlockPlacement(input: EditablePlacement, command: BlockCommand) {
  const { header, placement: p, source, committed } = input;
  const base = header.archetypes[p.archetype];
  if (!base?.interior || !command.changes.length) throw new Error('Missing editable source');
  const changes = command.changes.map((edit) => {
    const [x, y, z] = edit.cell;
    const [u, v] = turned(x + 0.5 - p.x, z + 0.5 - p.z, (4 - p.turn) % 4);
    return {
      ...edit,
      cell: [u, y - Math.floor(p.y / 2) - (source.product.grid.originY ?? 0), v] as const,
    };
  });
  const { patch, product } = rebuildStructure(
    source.product,
    resolveStructureCatalog(input.records),
    committed,
    changes,
  );
  const ticket = { ...command.expected, revision: command.expected.revision + 1 };
  const identity = {
    ticket,
    commandId: command.commandId,
    placement: p.id,
    source: p.archetype,
    slot: input.slot,
  };
  // Immutable base bricks belong to the source, never to a live GLB replacement.
  const authored = base.files.filter((f) => f.role !== 'bricks.bin');
  if (!patch.size) {
    const { bytes, ref } = liveQuads(identity, base, input.layersFor, undefined, base.bounds);
    const replacement: BlockPlacement = {
      ...identity,
      design: JSON.parse(JSON.stringify({ ...base, files: [...authored, ref] })),
      files: [...authored.map(() => new Uint8Array()), bytes],
    };
    return { replacement, patch, grid: source.product.grid };
  }
  const model = editGeometry(product, input.layersFor);
  const { grid } = product;
  const meters = header.blockMeters;
  const body = spatialVolumes(
    spatialGrid(grid, meters),
    product.hooks?.volumes ?? [],
    meters,
    meters,
  );
  const path = 'edits/' + ticket.revision + '/' + input.slot + '/';
  const refs = authored.filter((f) => f.role !== 'spatial.json');
  const files: Uint8Array[] = refs.map(() => new Uint8Array());
  const spatial = jsonLine(body);
  files.push(spatial);
  refs.push({ role: 'spatial.json', ...fileRef({ path: path + 'spatial.json', bytes: spatial }) });
  const { all } = collectStructureLights(grid, grid.states.map(describeBlockState), {});
  const [x, z] = base.pivot;
  const { min, max } = model;
  const bounds: RegionalArchetype['bounds'] = {
    min: [min[0]! - x, min[1]!, min[2]! - z],
    max: [max[0]! - x, max[1]!, max[2]! - z],
  };
  const { targets, bytes, ref } = liveQuads(
    identity,
    base,
    input.layersFor,
    model,
    bounds,
    product.bakedMesh.buriedLights,
  );
  const design = bindSources(
    {
      ...base,
      bounds,
      files: refs,
      targets: targets.length ? targets : undefined,
      lights: fromPivot({ lights: gridLights(grid, all) }, base.pivot).lights,
      interior: { ...base.interior, rooms: grid.roomRecords ?? [] },
    },
    header.archetypes,
  );
  const replacement: BlockPlacement = {
    ...identity,
    design: JSON.parse(JSON.stringify({ ...design, files: [...design.files, ref] })),
    files: [...files, bytes],
  };
  return { replacement, patch, grid };
}
