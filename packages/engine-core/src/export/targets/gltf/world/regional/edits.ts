import type {
  BlockCommand,
  BlockPlacement,
} from '../../../../../../../library/sdk/spec/gameplay/edits';
import type {
  RegionalHeader,
  RegionalPlacement,
  RegionalTarget,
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
import { structureArchetype } from '../../structure/structureArchetype';
import type { archetypeArray } from './arrays';
import { turned } from './columns';
import { fromPivot, gridLights } from './designs';
import { structureLayers } from './maps';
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
  // Omit absent optional fields exactly as the regional writer does.
  const replace = (
    design: BlockPlacement['design'],
    files: BlockPlacement['files'],
  ): BlockPlacement => ({
    ...identity,
    design: JSON.parse(JSON.stringify(design)),
    files,
  });
  if (!patch.size)
    return {
      replacement: replace(
        base,
        base.files.map(() => new Uint8Array()),
      ),
      patch,
      grid: source.product.grid,
    };
  const model = structureArchetype(product, source.modelSources);
  const layers = input.layersFor(model.tiles);
  const targets: RegionalTarget[] = [];
  const files: Uint8Array[] = [];
  const refs = [];
  const { grid } = product;
  const meters = header.blockMeters;
  const body = spatialVolumes(
    spatialGrid(grid, meters),
    product.hooks?.volumes ?? [],
    meters,
    meters,
  );
  const path = 'edits/' + ticket.revision + '/' + input.slot + '/';
  for (const [role, make] of [
    ['exterior.glb', model.glb],
    ['interior.glb', model.interior],
  ] as const) {
    if (!make) continue;
    const bytes = await make(layers, targets);
    const ref = fileRef({ path: path + role, bytes });
    const original = base.files.find((f) => f.role === role && f.sha256 === ref.sha256);
    files.push(original ? new Uint8Array() : bytes);
    refs.push(original ?? { role, layers: structureLayers(bytes), ...ref });
  }
  const spatial = jsonLine(body);
  files.push(spatial);
  refs.push({ role: 'spatial.json', ...fileRef({ path: path + 'spatial.json', bytes: spatial }) });
  const { all } = collectStructureLights(grid, grid.states.map(describeBlockState), {});
  const [x, z] = base.pivot;
  const { min, max } = model.bounds;
  const design = bindSources(
    {
      ...base,
      bounds: { min: [min[0] - x, min[1], min[2] - z], max: [max[0] - x, max[1], max[2] - z] },
      files: refs,
      targets: targets.length ? targets : undefined,
      lights: fromPivot({ lights: gridLights(grid, all) }, base.pivot).lights,
      interior: { ...base.interior, rooms: grid.roomRecords ?? [], shell: !!model.interior },
    },
    header.archetypes,
  );
  return { replacement: replace(design, files), patch, grid };
}
