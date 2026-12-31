/** One tile job of a regional world on a pool worker. */
import {
  runRegionalJob,
  type BuiltTile,
  type RegionalContext,
  type RegionalJob,
} from '@ashfox/engine-core/exports/regional';
import { sharedReader, type SharedInput } from './sharedInput';

export interface RegionalTileTask {
  readonly kind: 'build-regional-tile';
  readonly context: SharedInput;
  readonly job: RegionalJob;
}

export interface RegionalTileReply {
  readonly kind: 'build-regional-tile';
  readonly built: BuiltTile;
}

const openContext = sharedReader((context: RegionalContext) => context);
export const runRegionalTileTask = (task: RegionalTileTask): RegionalTileReply => ({
  kind: task.kind,
  built: runRegionalJob(task.job, openContext(task.context)),
});
