import { WORLD_LIFE_CATALOG } from '../content/worldLife.ts';
import { isWireRecord } from './wire.ts';
import { failWorldWire } from './worldWire.ts';

export const NPC_CLIPS = WORLD_LIFE_CATALOG.motions.resident;
export interface WorldModelBinding {
  readonly id: string;
  readonly clips: readonly string[];
  readonly scale: number;
}

export const worldModelFiles = (model: WorldModelBinding) =>
  model.clips.length ? (['glb', 'bat', 'batMeta'] as const) : (['glb'] as const);

export const isLifeName = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(value);

function animalBinding(animal: unknown): WorldModelBinding {
  if (
    !isWireRecord(animal) ||
    !isLifeName(animal.species) ||
    !isLifeName(animal.feed) ||
    typeof animal.scale !== 'number' ||
    !Number.isFinite(animal.scale) ||
    animal.scale <= 0
  )
    return failWorldWire('Invalid livestock model');
  return { id: animal.species, clips: ['walk', animal.feed], scale: animal.scale };
}

/** Validate identities and sidecar requirements before constructing manifest-relative paths. */
export function worldModelBindings(
  life: unknown,
  conflict: (id: string) => never = (id) => failWorldWire('Conflicting life model ' + id),
): WorldModelBinding[] {
  if (!isWireRecord(life)) return [];
  const models = new Map<string, WorldModelBinding>();
  const add = (model: WorldModelBinding) => {
    const old = models.get(model.id);
    if (old && (old.scale !== model.scale || old.clips.join() !== model.clips.join()))
      conflict(model.id);
    models.set(model.id, model);
  };
  for (const id of Array.isArray(life.residentModels) ? life.residentModels : []) {
    if (!isLifeName(id)) return failWorldWire('Invalid resident model');
    add({ id, clips: NPC_CLIPS, scale: 1 });
  }
  for (const animal of Array.isArray(life.animals) ? life.animals : []) add(animalBinding(animal));
  for (const flock of Array.isArray(life.flocks) ? life.flocks : []) {
    if (!isWireRecord(flock) || !isLifeName(flock.model))
      return failWorldWire('Invalid flock model');
    add({ id: flock.model, clips: WORLD_LIFE_CATALOG.motions.flight, scale: 0.42 });
  }
  for (const vehicle of Array.isArray(life.vehicles) ? life.vehicles : []) {
    if (!isWireRecord(vehicle) || !isLifeName(vehicle.model) || !isLifeName(vehicle.kind))
      return failWorldWire('Invalid vehicle model');
    add({ id: vehicle.model, clips: [], scale: 1 });
  }
  return [...models.keys()].sort().map((id) => models.get(id)!);
}

export const worldLifeModels = (life: unknown): string[] =>
  worldModelBindings(life).map((m) => m.id);

/** Per-archetype NPC sidecars, each stored at `npcs/<archetype><suffix>` of a world. */
const WORLD_NPC_FILES = {
  glb: '.glb',
  bat: '.bat.bin',
  batMeta: '.bat.json',
} as const;
export type WorldNpcFileKind = keyof typeof WORLD_NPC_FILES;

/** World-relative path of one NPC sidecar; the world build, server and readers resolve it here. */
export const worldNpcFile = (archetype: string, file: WorldNpcFileKind): string =>
  `npcs/${archetype}${WORLD_NPC_FILES[file]}`;
