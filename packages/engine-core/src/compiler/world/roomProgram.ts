import { parseSoundUnit, sharedBanks } from '@ashfox/audio-core';
import { compareText } from '@ashfox/internal-contracts';
import type { RoomProgram } from '../../../../../packages/library/sdk/spec/ambience';
import { defaultPaths } from '../../project/stdlib/defaults';

/** Only reachable profiles and their impulse programs participate in the scene digest. */
export function resolveRoomProgram(read: (path: string) => string | undefined): RoomProgram {
  const modules = defaultPaths(read, 'sound').map((file) => {
    const source = read(file);
    if (source === undefined) throw new Error('Missing sound bank ' + file);
    return { file, banks: parseSoundUnit(source, file).banks };
  });
  const lookup = sharedBanks(modules);
  const profiles: Record<string, RoomProgram['profiles'][string]> = Object.create(null);
  const surfaces: Record<string, RoomProgram['surfaces'][string]> = Object.create(null);
  const impulses: Record<string, RoomProgram['impulses'][string]> = Object.create(null);
  const zones: RoomProgram['zones'][number][] = [];
  function bind(id: string) {
    if (profiles[id]) return;
    const profile = lookup('room', id);
    if (!profile) throw new Error('Unknown room profile ' + id);
    const response = lookup('room_ir', profile.impulse);
    if (!response) throw new Error('Unknown room impulse ' + profile.impulse);
    const impulse = 'ambience/reverb/' + profile.impulse;
    impulses[impulse] = response;
    profiles[id] = { ...profile, impulse };
  }
  function addBoundary(id: string) {
    const { surfaces: ids, ...boundary } = lookup('boundary', id)!;
    if (boundary.profile) bind(boundary.profile);
    for (const key of ids) {
      if (surfaces[key]) throw new Error('Conflicting acoustic surface ' + key);
      surfaces[key] = boundary;
    }
  }
  for (const { kind, id } of modules.flatMap((m) => m.banks)) {
    if (kind === 'boundary') addBoundary(id);
    if (kind === 'zone') {
      const zone = lookup(kind, id)!;
      bind(zone.profile);
      zones.push({ id, ...zone });
    }
  }
  if (zones.length > 64 || Object.keys(impulses).length > 16)
    throw new Error('Room program budget exceeded');
  zones.sort((a, b) => a.priority - b.priority || compareText(a.id, b.id));
  return { surfaces, profiles, zones, impulses };
}
