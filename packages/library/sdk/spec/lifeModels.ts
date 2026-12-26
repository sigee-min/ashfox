import { WORLD_LIFE_CATALOG } from '../content/worldLife.ts';
import { failWorldWire } from './worldWire.ts';

export interface WorldModelBinding {
  readonly id: string;
  readonly scale: number;
  readonly actions: Readonly<Record<string, string>>;
}

/** Only the requested actions of a nominally resolved model enter world playback. */
export function worldModelBinding(
  id: string,
  role: keyof typeof WORLD_LIFE_CATALOG.motions,
  scale: number,
  clips: readonly { readonly id: string; readonly actions?: readonly string[] }[],
): WorldModelBinding {
  if (!id || !Number.isFinite(scale) || scale <= 0)
    return failWorldWire('Invalid world model ' + id);
  const bindings = new Map<string, string>();
  for (const clip of clips)
    for (const action of clip.actions ?? []) {
      if (bindings.has(action)) return failWorldWire(id + ' has ambiguous action ' + action);
      bindings.set(action, clip.id);
    }
  const actions = Object.fromEntries(
    WORLD_LIFE_CATALOG.motions[role].map((action) => {
      const clip = bindings.get(action);
      if (!clip) return failWorldWire(id + ' lacks required action ' + action);
      return [action, clip];
    }),
  );
  return { id, scale, actions };
}

/** Per-archetype NPC sidecars, each stored at `npcs/<archetype><suffix>` of a world. */
const WORLD_NPC_FILES = {
  glb: '.glb',
  bat: '.bat.bin',
  batMeta: '.bat.json',
} as const;
export type WorldNpcFileKind = keyof typeof WORLD_NPC_FILES;

/** World-relative path of one NPC sidecar; the world build, server and readers resolve it here. */
export const worldNpcFile = (archetype: string, file: WorldNpcFileKind): string => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(archetype)) return failWorldWire('Invalid NPC archetype');
  return `npcs/${archetype}${WORLD_NPC_FILES[file]}`;
};
