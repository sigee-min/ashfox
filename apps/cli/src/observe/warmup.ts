import { randomUUID } from 'node:crypto';
import { BroadcastChannel } from 'node:worker_threads';
import type { ChromeRenderer } from './chrome';

/** Receives readiness from the worker preparing this invocation's sealed world. */
export const openRendererWarmup = (renderer: ChromeRenderer, signal: AbortSignal) => {
  const channel = new BroadcastChannel(randomUUID());
  channel.addEventListener(
    'message',
    () => {
      if (!signal.aborted) renderer.warmup();
    },
    { once: true },
  );
  return {
    channel: channel.name,
    close: () => channel.close(),
  };
};

export const notifyRendererWarmup = (name: string): void => {
  const channel = new BroadcastChannel(name);
  try {
    channel.postMessage(null);
  } finally {
    channel.close();
  }
};
