import { isWireRecord } from './wire.ts';
import { failWorldWire } from './worldWire.ts';

export const WORLD_VEHICLE_MODELS = {
  sedan: 'parked_sedan',
  taxi: 'urban_taxi',
  van: 'parked_van',
} as const;
export const WORLD_FAUNA_CLIPS = {
  chicken: ['walk', 'peck'],
  cow: ['walk', 'graze'],
  sheep: ['walk', 'graze'],
  flock_bird: ['glide', 'flap'],
} as const;

const vehicleModels = new Set<string>(Object.values(WORLD_VEHICLE_MODELS));
export const isWorldVehicleModel = (id: string) => vehicleModels.has(id);
export const worldModelFiles = (id: string) =>
  isWorldVehicleModel(id) ? (['glb'] as const) : (['glb', 'bat', 'batMeta'] as const);

/** Resolve only known model IDs before constructing any manifest-relative paths. */
export function worldLifeModels(life: unknown): string[] {
  if (!isWireRecord(life)) return [];
  const ids = new Set<string>(Array.isArray(life.archetypes) ? life.archetypes : []);
  for (const animal of Array.isArray(life.animals) ? life.animals : []) {
    const id = isWireRecord(animal) ? animal.species : undefined;
    if (typeof id !== 'string' || id === 'flock_bird' || !Object.hasOwn(WORLD_FAUNA_CLIPS, id))
      return failWorldWire('Invalid livestock species');
    ids.add(id);
  }
  if (Array.isArray(life.flocks) && life.flocks.length) ids.add('flock_bird');
  for (const vehicle of Array.isArray(life.vehicles) ? life.vehicles : []) {
    const kind = isWireRecord(vehicle) ? vehicle.kind : undefined;
    if (typeof kind !== 'string' || !Object.hasOwn(WORLD_VEHICLE_MODELS, kind))
      return failWorldWire('Invalid vehicle kind');
    ids.add(WORLD_VEHICLE_MODELS[kind as keyof typeof WORLD_VEHICLE_MODELS]);
  }
  return [...ids].sort();
}
