import { resolveCivilProfiles } from '../../src/compiler/world/civilProfiles';
import { resolveSurfaces } from '../../src/compiler/surface/surfaces';
import { createRecordScope } from '../../src/project/stdlib/records';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import { STD_LOOK_LIBRARY } from './look';

export const surfaceWorld = (suffix: string, change = (text: string) => text) => {
  const files = new Map(
    [...STD_LOOK_LIBRARY].map(([spec, body]) => {
      if (spec === 'std/world/surface/terrain') {
        body = body
          .replace('tiles = [bridge_arch]', 'tiles = [arch_' + suffix + ']')
          .replace(
            'tiles = [beach_sand, sand]; strata = [beach_sand,',
            'tiles = [sand_' + suffix + ', sand]; strata = [sand_' + suffix + ',',
          );
      }
      if (
        spec === 'std/world/biome/terrain' ||
        spec === 'std/world/surface/terrain' ||
        spec === 'std/world/road/profiles'
      )
        body = change(body);
      return [virtualLibraryLogicalPath(spec), body] as const;
    }),
  );
  const { records } = createRecordScope(files.keys(), (path) => files.get(path));
  return { surfaces: resolveSurfaces(records), profiles: resolveCivilProfiles(records) };
};
