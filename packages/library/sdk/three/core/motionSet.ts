import { actorEngines } from './actor';
import { readPoseRig, releasePoseRig, type AshfoxPoseRig } from './pose';
import { loadPoseModule } from './actorPose';
import { resolveRelUrl } from './assetUrl';
import { verifyGameBytes } from './helpers';
import type { AshfoxManifest, AshfoxMotionSet } from './types';
import { motionDependency, type GameMotionSet } from '../../spec/gameManifest';

type MotionEntry = {
  users: number;
  request: AbortController;
  ready: Promise<AshfoxPoseRig>;
  rig?: AshfoxPoseRig;
};
function checkMotionRecord(m: GameMotionSet, rig: AshfoxPoseRig, doc: AshfoxManifest) {
  const actions = rig.clips.flatMap((c) =>
    c.actions.map((name) => ({ name, clipId: c.name, durationSeconds: c.duration })),
  );
  const deps = { sound: new Set<string>(), vfx: new Set<string>() };
  for (const c of rig.clips) {
    for (const cue of (c.extras.ashfoxCues ?? []) as { kind: string; name: string }[]) {
      if (cue.kind === 'sound' || cue.kind === 'vfx')
        deps[cue.kind].add(motionDependency(doc.assets, cue.kind, cue.name));
    }
  }
  if (
    actions.length !== m.clips.length ||
    actions.some(
      ({ name, clipId, durationSeconds }, i) =>
        name !== m.clips[i]!.name ||
        clipId !== m.clips[i]!.clipId ||
        durationSeconds !== m.clips[i]!.durationSeconds,
    ) ||
    deps.sound.size !== m.sounds.length ||
    m.sounds.some((s) => !deps.sound.has(s)) ||
    deps.vfx.size !== m.effects.length ||
    m.effects.some((s) => !deps.vfx.has(s))
  )
    throw new Error('Invalid motion metadata ' + m.id);
}

async function fetchMotion(
  file: GameMotionSet['file'],
  base: string | undefined,
  read: typeof fetch,
  signal: AbortSignal,
) {
  await loadPoseModule(read);
  signal.throwIfAborted();
  const response = await read(resolveRelUrl(file.path, base), { signal });
  if (!response.ok || !response.body) throw new Error('Motion HTTP ' + response.status);
  const reader = response.body.getReader();
  const bytes = new Uint8Array(file.byteLength);
  let offset = 0;
  const cancel = () => void reader.cancel().catch(() => {});
  signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes.set(value, offset);
      offset += value.length;
    }
    if (offset !== bytes.length) throw new Error('Truncated motion');
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
  }
  await verifyGameBytes(bytes.buffer, file);
  signal.throwIfAborted();
  return readPoseRig(bytes, null);
}

function acquireMotion(
  entries: Map<string, MotionEntry>,
  read: typeof fetch | undefined,
  set: GameMotionSet,
  base: string | undefined,
) {
  const key = set.file.sha256;
  let entry = entries.get(key);
  if (entry?.request.signal.aborted) entry = undefined;
  if (!entry) {
    if (!read || entries.size >= 6)
      throw new Error('Motion loading capacity exceeded or missing fetch');
    const request = new AbortController();
    const pending: MotionEntry = {
      users: 0,
      request,
      ready: fetchMotion(set.file, base, read, request.signal).then((rig) => {
        if (request.signal.aborted) {
          releasePoseRig(rig);
          request.signal.throwIfAborted();
        }
        return (pending.rig = rig);
      }),
    };
    entries.set(key, pending);
    entry = pending;
  }
  entry.users++;
  const release = () => {
    if (--entry.users) return;
    if (entries.get(key) === entry) entries.delete(key);
    entry.request.abort();
    if (entry.rig) releasePoseRig(entry.rig);
  };
  return { entry, release };
}

export function motionLoader(
  manifest: () => Promise<AshfoxManifest>,
  url: string | undefined,
  read: typeof fetch | undefined,
  disposed: () => boolean,
) {
  const entries = new Map<string, MotionEntry>();
  let revision = 0;
  function invalidate() {
    revision++;
    for (const entry of entries.values()) if (!entry.rig) entry.request.abort();
  }
  async function loadMotionSet(id: string, signal?: AbortSignal): Promise<AshfoxMotionSet> {
    if (disposed()) throw new Error('Ashfox runtime disposed');
    const generation = revision;
    signal?.throwIfAborted();
    const doc = await manifest();
    signal?.throwIfAborted();
    const set = doc.motions?.find((s) => s.id === id);
    if (!set || generation !== revision) throw new Error('Unknown or expired motion ' + id);
    const { entry, release } = acquireMotion(entries, read, set, doc.baseUrl ?? url);
    let closed = false;
    const close = () => {
      if (!closed) {
        closed = true;
        release();
      }
    };
    let cancel: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      cancel = () => {
        close();
        reject(signal?.reason);
      };
    });
    signal?.addEventListener('abort', cancel!, { once: true });
    try {
      const rig = await Promise.race([entry.ready, cancelled]);
      signal?.throwIfAborted();
      if (generation !== revision) throw new Error('Expired motion ' + id);
      checkMotionRecord(set, rig, doc);
      return {
        release: close,
        attach(actor) {
          const binding = actorEngines.get(actor)?.motions;
          if (
            !binding ||
            closed ||
            generation !== revision ||
            !doc.assets.includes(binding.asset) ||
            !set.models.includes(binding.asset.id)
          )
            throw new Error('Invalid motion attachment');
          const detach = binding.attach({ id, rig, release });
          entry.users++;
          return detach;
        },
      };
    } catch (error) {
      close();
      throw error;
    } finally {
      signal?.removeEventListener('abort', cancel!);
    }
  }
  return { loadMotionSet, invalidate };
}
