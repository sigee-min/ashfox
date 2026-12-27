import type {
  BlockAuthority,
  BlockCommand,
  BlockFailure,
  BlockProduct,
} from '../../../../spec/gameplay/edits';
import type { NavigationChange } from '../../../../spec/gameplay/navigation';
import type { RegionalRevision } from '../../../../spec/regionalIndex';

export function matchesBlockRevision(a: RegionalRevision, b: RegionalRevision) {
  return (
    a.world === b.world &&
    a.generation === b.generation &&
    a.baseDigest === b.baseDigest &&
    a.revision === b.revision
  );
}

function blockObstruction(
  bounds: readonly NavigationChange[],
  occupants: Iterable<NavigationChange>,
): BlockFailure | undefined {
  for (const { min, max } of occupants) {
    if (
      min.length !== 3 ||
      max.length !== 3 ||
      min.some((n, i) => !Number.isFinite(n) || !Number.isFinite(max[i]) || n >= max[i]!)
    )
      return 'invalid';
    if (bounds.some((b) => min.every((n, i) => n < b.max[i]! && max[i]! > b.min[i]!)))
      return 'obstructed';
  }
}

/** Snapshot the command before any asynchronous work. The caller owns cancellation
 * and invokes check again immediately before the single regional swap. */
export class BlockTransaction {
  private constructor(
    readonly command: BlockCommand,
    readonly bounds: readonly NavigationChange[],
    private readonly authority: BlockAuthority,
  ) {}

  static begin(
    input: BlockCommand,
    current: RegionalRevision,
    meters: number,
    authority: BlockAuthority,
  ): BlockTransaction | BlockFailure {
    if (
      !input?.expected ||
      typeof input.commandId !== 'string' ||
      !input.commandId.trim() ||
      !Array.isArray(input.changes) ||
      !input.changes.length ||
      !Number.isSafeInteger(authority.limit) ||
      authority.limit < 1 ||
      !Number.isFinite(meters) ||
      meters <= 0
    )
      return 'invalid';
    if (input.changes.length > authority.limit) return 'oversized';
    if (
      !matchesBlockRevision(input.expected, current) ||
      !Number.isSafeInteger(current.revision + 1)
    )
      return 'stale';
    const command = structuredClone(input);
    const unique = new Set<string>();
    const bounds: NavigationChange[] = [];
    for (const change of command.changes) {
      if (
        !change ||
        !Array.isArray(change.cell) ||
        change.cell.length !== 3 ||
        !change.cell.every((n) => (n | 0) === n) ||
        unique.has(change.cell.join()) ||
        (change.action !== 'break' && change.action !== 'place') ||
        typeof change.material !== 'string' ||
        !change.material.trim()
      )
        return 'invalid';
      const [x, y, z] = change.cell;
      unique.add(change.cell.join());
      bounds.push({
        min: [x * meters, y * meters, z * meters],
        max: [(x + 1) * meters, (y + 1) * meters, (z + 1) * meters],
      });
      Object.freeze(change.cell);
      Object.freeze(change);
    }
    Object.freeze(command.changes);
    Object.freeze(command.expected);
    const tx = new BlockTransaction(Object.freeze(command), bounds, authority);
    return tx.check(current) ?? tx;
  }

  check(current: RegionalRevision): BlockFailure | undefined {
    if (!matchesBlockRevision(this.command.expected, current)) return 'stale';
    if (!this.authority.permit(this.command)) return 'denied';
    return blockObstruction(this.bounds, this.authority.occupants());
  }

  dependencies(product: BlockProduct) {
    const { commandId, expected, changes } = this.command;
    if (
      product.commandId !== commandId ||
      !matchesBlockRevision(product.ticket, {
        ...expected,
        revision: expected.revision + 1,
      })
    )
      return;
    const columns = new Map<string, readonly [number, number]>();
    for (const {
      cell: [x, , z],
    } of changes)
      columns.set(x + ',' + z, [x, z]);
    for (const [x, z] of product.columns) columns.set(x + ',' + z, [x, z]);
    return [...columns.values()];
  }
}
