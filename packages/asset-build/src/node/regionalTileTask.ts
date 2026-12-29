/** One tile job of a regional world on a pool worker. */
import { deserialize } from 'node:v8';
import {
  runRegionalJob,
  type BuiltTile,
  type RegionalContext,
  type RegionalJob,
} from '@ashfox/engine-core/exports/regional';

export interface RegionalTileTask {
  readonly kind: 'build-regional-tile';
  /** Names the context, which a worker reads once. */
  readonly key: string;
  readonly context: SharedArrayBuffer;
  readonly job: RegionalJob;
}

export interface RegionalTileReply {
  readonly kind: 'build-regional-tile';
  readonly built: BuiltTile;
}

// Interleaved walks can lend the same worker to different contexts.
// Keep the last pair, independent of the number of worlds in the workspace.
const held = new Map<string, RegionalContext>();
export const runRegionalTileTask = (task: RegionalTileTask): RegionalTileReply => {
  let context = held.get(task.key);
  if (!context) {
    context = deserialize(new Uint8Array(task.context)) as RegionalContext;
    if (held.size === 2) held.delete(held.keys().next().value!);
    held.set(task.key, context);
  }
  return { kind: task.kind, built: runRegionalJob(task.job, context) };
};
