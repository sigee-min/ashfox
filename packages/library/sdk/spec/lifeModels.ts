import { failWorldWire } from './worldWire.ts';

export interface WorldModelBinding {
  readonly id: string;
  readonly actions: Readonly<Record<string, string>>;
}

/** Only the requested actions of a nominally resolved model enter world playback. */
export function worldModelBinding(
  id: string,
  required: readonly string[],
  clips: readonly { readonly id: string; readonly actions?: readonly string[] }[],
  optional: readonly string[],
): WorldModelBinding {
  if (!id) return failWorldWire('Invalid world model ' + id);
  const bindings = new Map<string, string>();
  for (const clip of clips)
    for (const action of clip.actions ?? []) {
      if (bindings.has(action)) return failWorldWire(id + ' has ambiguous action ' + action);
      bindings.set(action, clip.id);
    }
  const actions = Object.fromEntries(
    [...required, ...optional.filter((action) => bindings.has(action))].map((action) => {
      const clip = bindings.get(action);
      if (!clip) return failWorldWire(id + ' lacks required action ' + action);
      return [action, clip];
    }),
  );
  return { id, actions };
}
