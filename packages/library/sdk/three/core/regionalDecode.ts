/** Decode placement lists and expand vegetation away from the renderer. The
 * byte views are exact transfers, never a neighbouring section or edit pack. */
import type { RegionalDecoration, RegionalPlacement } from '../../spec/regionalIndex';

interface RegionalDecodeInput {
  bytes: Uint8Array<ArrayBuffer>;
  grid?: { x: number; z: number; side: number; height: Int16Array<ArrayBuffer> };
}

function decodeRegionalList({ bytes, grid }: RegionalDecodeInput): RegionalPlacement[] {
  const list = JSON.parse(new TextDecoder().decode(bytes));
  if (!grid) return list;
  const { x, z, side, height } = grid;
  return (list as RegionalDecoration[]).flatMap(({ archetype, cells, turns }) =>
    cells.map((cell, at) => ({
      id: x + '/' + z + '/' + cell,
      support: {
        mode: 'contact' as const,
        cells: [
          [
            '',
            x * side + (cell % side),
            Math.floor((height[cell]! - 1) / 2),
            z * side + Math.floor(cell / side),
          ] as const,
        ],
      },
      archetype,
      x: x * side + (cell % side) + 0.5,
      y: height[cell]!,
      z: z * side + Math.floor(cell / side) + 0.5,
      turn: turns[at] as RegionalPlacement['turn'],
    })),
  );
}

type RegionalListResult = {
  id: number;
  rows?: RegionalPlacement[];
  height?: Int16Array<ArrayBuffer>;
  error?: string;
};
function regionalListWorker(
  scope: {
    onmessage: (event: MessageEvent<RegionalDecodeInput & { id: number }>) => void;
    postMessage: (value: RegionalListResult, transfer: Transferable[]) => void;
  },
  decode: typeof decodeRegionalList,
) {
  scope.onmessage = ({ data }) => {
    const { id, grid } = data;
    try {
      const rows = decode(data);
      scope.postMessage({ id, rows, height: grid?.height }, grid ? [grid.height.buffer] : []);
    } catch (error) {
      scope.postMessage({ id, error: String(error) }, []);
    }
  };
}

export class RegionalDecoder {
  private worker?: Worker;
  private serial = 0;
  private readonly pending = new Map<number, (result: RegionalListResult) => void>();

  private start() {
    const url = URL.createObjectURL(
      new Blob(
        ['(', regionalListWorker.toString(), ')(self,', decodeRegionalList.toString(), ')'],
        { type: 'text/javascript' },
      ),
    );
    try {
      const worker = new Worker(url);
      worker.onmessage = ({ data }: MessageEvent<RegionalListResult>) =>
        this.pending.get(data.id)?.(data);
      worker.onerror = (event) => this.dispose(event.message);
      return worker;
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  async list(input: RegionalDecodeInput, signal: AbortSignal) {
    signal.throwIfAborted();
    if (typeof Worker === 'undefined')
      return { rows: decodeRegionalList(input), height: input.grid?.height };
    const worker = (this.worker ??= this.start());
    const id = ++this.serial;
    const { bytes, grid } = input;
    const owned = bytes.byteLength === bytes.buffer.byteLength ? bytes : bytes.slice();
    const transfers: Transferable[] = [owned.buffer];
    if (grid) transfers.push(grid.height.buffer);
    const abort = () => this.pending.get(id)?.({ id });
    try {
      const result = await new Promise<RegionalListResult>((resolve) => {
        this.pending.set(id, resolve);
        signal.addEventListener('abort', abort, { once: true });
        worker.postMessage({ id, bytes: owned, grid }, transfers);
      });
      signal.throwIfAborted();
      if (!result.rows) throw new Error(result.error ?? 'Invalid regional list');
      return { rows: result.rows, height: result.height };
    } finally {
      signal.removeEventListener('abort', abort);
      this.pending.delete(id);
    }
  }

  dispose(error = 'Disposed regional decoder') {
    this.worker?.terminate();
    this.worker = undefined;
    for (const [id, finish] of this.pending) finish({ id, error });
    this.pending.clear();
  }
}
