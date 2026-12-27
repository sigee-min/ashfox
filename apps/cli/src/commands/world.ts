import { parseArgs } from 'node:util';
import { openBlockHost } from '@ashfox/asset-build';
import { CLI_USAGE } from './usage';

type Host = Awaited<ReturnType<typeof openBlockHost>>;
type Product = Awaited<ReturnType<Host['prepare']>>;
type Request =
  | { op: 'state' | 'close' }
  | { op: 'prepare'; command: Parameters<Host['prepare']>[0] }
  | { op: 'confirm' | 'resynchronise'; receipt: Parameters<Host['confirm']>[0] }
  | {
      op: 'discard';
      command: Parameters<Host['discard']>[0];
      reason: Parameters<Host['discard']>[1];
    };

const MIB = 1024 * 1024;

async function* requests(signal: AbortSignal) {
  const line = Buffer.alloc(MIB);
  let count = 0;
  const stop = () => process.stdin.destroy();
  signal.addEventListener('abort', stop, { once: true });
  try {
    for await (const chunk of process.stdin) {
      let start = 0;
      while (start < chunk.length) {
        const lf = chunk.indexOf(10, start);
        const end = lf < 0 ? chunk.length : lf;
        if (count + end - start > line.length) throw new Error('Oversized world host request');
        count += chunk.copy(line, count, start, end);
        if (lf < 0) break;
        yield new TextDecoder('utf-8', { fatal: true }).decode(line.subarray(0, count));
        count = 0;
        start = lf + 1;
      }
    }
    if (count) throw new Error('Truncated world host request');
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

function frame(state: Host['state'], product?: Product, error?: string) {
  const parts: Uint8Array[] = [];
  let bytes = 0;
  const part = (data: Uint8Array) => {
    const offset = bytes;
    bytes += data.byteLength;
    parts.push(data);
    return { offset, length: data.byteLength };
  };
  const result = product && {
    ...product,
    placements: product.placements.map((p) => ({ ...p, files: p.files.map(part) })),
    completed: product.completed.map((c) => ({ ...c, bytes: part(c.bytes) })),
  };
  const header = Buffer.from(
    JSON.stringify({ ok: error === undefined, state, bytes, product: result, error }) + '\n',
  );
  if (header.length > 16 * MIB || !Number.isSafeInteger(bytes))
    throw new Error('Oversized world host response');
  return [header, ...parts];
}

async function respond(host: Host, line: string, signal: AbortSignal) {
  let product: Product | undefined;
  try {
    const request: Request = JSON.parse(line);
    switch (request.op) {
      case 'prepare':
        product = await host.prepare(request.command, signal);
        break;
      case 'confirm':
        host.confirm(request.receipt);
        break;
      case 'resynchronise':
        host.resynchronise(request.receipt);
        break;
      case 'discard':
        host.discard(request.command, request.reason);
        break;
      case 'state':
        break;
      case 'close':
        return { close: true, parts: frame(host.state) };
      default:
        throw new Error('Unknown world host operation');
    }
    return { close: false, parts: frame(host.state, product) };
  } catch (error) {
    if (product) host.discard(host.state.pending!, 'cancelled');
    return {
      close: false,
      parts: frame(
        host.state,
        undefined,
        error instanceof Error ? error.message : 'Invalid request',
      ),
    };
  }
}

async function send(parts: Uint8Array[], signal: AbortSignal) {
  for (const part of parts) {
    signal.throwIfAborted();
    if (part.length)
      await new Promise<void>((resolve, reject) => {
        process.stdout.write(part, (error) => (error ? reject(error) : resolve()));
      });
  }
}

export async function runWorldCommand(args: readonly string[], signal: AbortSignal) {
  let host: Host | undefined;
  try {
    const { positionals, values } = parseArgs({
      args: args.slice(2),
      allowPositionals: true,
      options: {
        generation: { type: 'string' },
        epoch: { type: 'string' },
        bytes: { type: 'string' },
      },
    });
    if (args[1] !== 'host' || positionals.length !== 1)
      throw new Error('Usage: ashfox ' + CLI_USAGE.world.synopsis);
    host = await openBlockHost(positionals[0]!, {
      expectedGeneration: values.generation,
      epoch: values.epoch === undefined ? undefined : Number(values.epoch),
      bytes: values.bytes === undefined ? undefined : Number(values.bytes),
      signal,
    });
    await send(frame(host.state), signal);
    for await (const line of requests(signal)) {
      const { close, parts } = await respond(host, line, signal);
      await send(parts, signal);
      if (close) break;
    }
  } catch (error) {
    process.stderr.write((error instanceof Error ? error.message : 'World host failed') + '\n');
    process.exitCode = signal.aborted ? 130 : 1;
  } finally {
    host?.close();
  }
}
