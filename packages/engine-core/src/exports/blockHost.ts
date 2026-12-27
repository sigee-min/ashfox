import type {
  BlockCommand,
  BlockProduct,
  BlockResult,
} from '../../../library/sdk/spec/gameplay/edits';
import type { RegionalRevision } from '../../../library/sdk/spec/regionalIndex';

export interface BlockHostOptions {
  readonly epoch?: number;
  readonly expectedGeneration?: string;
  readonly bytes?: number;
  readonly signal?: AbortSignal;
}

export interface BlockHostState {
  readonly status: 'preparing' | 'prepared' | 'committed' | 'uncertain';
  readonly revision: RegionalRevision;
  readonly pending?: BlockCommand;
}

type Receipt = Extract<BlockResult, { command: BlockCommand }>;

export interface BlockHost {
  readonly state: BlockHostState;
  prepare(command: BlockCommand, signal?: AbortSignal): Promise<BlockProduct>;
  confirm(receipt: Receipt): BlockHostState;
  discard(command: BlockCommand, reason: 'rejected' | 'cancelled' | 'uncertain'): BlockHostState;
  resynchronise(verified: Receipt): BlockHostState;
  close(): void;
}

export declare function openBlockHost(file: string, options?: BlockHostOptions): Promise<BlockHost>;
