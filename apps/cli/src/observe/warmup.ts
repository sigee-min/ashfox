import { randomUUID } from 'node:crypto';
import { BroadcastChannel } from 'node:worker_threads';
import { assertObservationActive } from './cancellation';
import type { ChromeRenderer } from './chrome';

/** Receives readiness from the worker preparing this invocation's sealed world. */
export const openRendererWarmup = (renderer: ChromeRenderer, signal: AbortSignal) => {
  const channel = new BroadcastChannel(randomUUID());
  let finish: () => void;
  const start = async () => {
    assertObservationActive(signal);
    await renderer.start();
  };
  const ready = new Promise<void>((resolve) => {
    finish = resolve;
    channel.addEventListener('message', () => resolve(start()), { once: true });
  });
  // Preparation and warmup overlap. Report any browser error after preparation has settled.
  void ready.catch(() => {});
  return {
    channel: channel.name,
    ready,
    close: () => {
      channel.close();
      finish();
    },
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
