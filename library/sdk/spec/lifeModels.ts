import { WORLD_LIFE_CATALOG } from '../content/worldLife.ts';
import { isWireRecord } from './wire.ts';
import { failWorldWire } from './worldWire.ts';

export const WORLD_VEHICLE_MODELS = WORLD_LIFE_CATALOG.vehicles;
export const WORLD_LIVESTOCK = WORLD_LIFE_CATALOG.livestock;
export const WORLD_FLOCK_MODEL = WORLD_LIFE_CATALOG.flock;
export const WORLD_FAUNA_CLIPS = {
  [WORLD_LIVESTOCK.poultry]: WORLD_LIFE_CATALOG.motions.poultry,
  [WORLD_LIVESTOCK.largeGrazer]: WORLD_LIFE_CATALOG.motions.grazing,
  [WORLD_LIVESTOCK.smallGrazer]: WORLD_LIFE_CATALOG.motions.grazing,
  [WORLD_FLOCK_MODEL]: WORLD_LIFE_CATALOG.motions.flight,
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
    if (typeof id !== 'string' || id === WORLD_FLOCK_MODEL || !Object.hasOwn(WORLD_FAUNA_CLIPS, id))
      return failWorldWire('Invalid livestock species');
    ids.add(id);
  }
  if (Array.isArray(life.flocks) && life.flocks.length) ids.add(WORLD_FLOCK_MODEL);
  for (const vehicle of Array.isArray(life.vehicles) ? life.vehicles : []) {
    const kind = isWireRecord(vehicle) ? vehicle.kind : undefined;
    if (typeof kind !== 'string' || !Object.hasOwn(WORLD_VEHICLE_MODELS, kind))
      return failWorldWire('Invalid vehicle kind');
    ids.add(WORLD_VEHICLE_MODELS[kind as keyof typeof WORLD_VEHICLE_MODELS]);
  }
  return [...ids].sort();
}
