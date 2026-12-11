import { round2 } from '@ashfox/internal-contracts';
import type { Vec3 } from '../../../model/identity';
import type { AcousticSpace } from '../../../project/structure/contract';
import { structureFrameOffset } from '../../structure/meta/frame';
import type { WorldCompiledSettlement } from '../contract';
import { placementWorldPoint } from '../footprint';
import type { LitBuilding } from './ambient';
import type {
  WorldAnimal,
  WorldSoundCue,
  WorldSoundLayer,
  WorldSoundZone,
  WorldStageLevels,
} from './lifeTypes';

const levels = (
  dawn: number,
  noon: number,
  golden_hour: number,
  night: number,
): WorldStageLevels => ({ dawn, noon, golden_hour, night });

const WORKDAY = levels(0.5, 1, 0.6, 0);
const FIRESIDE = levels(0.7, 0.4, 0.9, 1);
const TAVERN_HOURS = levels(0.1, 0.5, 1, 0.8);
const ALWAYS = levels(1, 1, 1, 1);

const loop = (cue: WorldSoundCue, gain: number, at: WorldStageLevels): WorldSoundLayer => ({
  cue,
  gain,
  levels: at,
});
const occasional = (
  cue: WorldSoundCue,
  gain: number,
  at: WorldStageLevels,
  everyS: readonly [number, number],
): WorldSoundLayer => ({ ...loop(cue, gain, at), everyS });

const round3 = (p: Vec3): Vec3 => [round2(p[0]), round2(p[1]), round2(p[2])];

interface Voice {
  readonly kind: WorldSoundZone['kind'];
  readonly innerRadius: number;
  readonly radius: number;
  readonly layers: readonly WorldSoundLayer[];
}

const FORGE: Voice = {
  kind: 'forge',
  innerRadius: 4,
  radius: 34,
  layers: [
    occasional('anvil_strike', 0.8, WORKDAY, [0.7, 6]),
    loop('forge_crackle', 0.5, levels(0.7, 1, 0.8, 0.25)),
  ],
};
const TAVERN: Voice = {
  kind: 'tavern',
  innerRadius: 6,
  radius: 24,
  layers: [loop('tavern_murmur', 0.6, TAVERN_HOURS), loop('hearth_crackle', 0.35, FIRESIDE)],
};
const CHAPEL: Voice = {
  kind: 'chapel',
  innerRadius: 12,
  radius: 90,
  layers: [occasional('chapel_bell', 0.6, levels(1, 0.5, 1, 0), [180, 300])],
};

type SoundSite = Pick<WorldSoundZone, 'position' | 'space'>;

/** A bell rings from the top of its tower. */
const bellSite = ({ placement: p, grid }: LitBuilding): SoundSite => ({
  position: round3([
    p.position[0],
    p.padElevation + grid.size[1] + (grid.originY ?? 0) - 2,
    p.position[2],
  ]),
  space: 'outdoor',
});

/** The room a building's fire burns in, or the middle of its ground floor. */
const soundSite = ({ placement, grid, lights }: LitBuilding): SoundSite => {
  const fire = lights.find((l) => l.kind === 'hearth');
  const [ox, oy, oz] = structureFrameOffset(grid);
  const local: Vec3 = fire?.position ?? [0, 1.6, 0];
  const [x, y, z] = [local[0] - ox, local[1] - oy, local[2] - oz];
  const room = grid.rooms.find(
    ({ from, to }) =>
      x >= from[0] &&
      x <= to[0] + 1 &&
      y >= from[1] &&
      y <= to[1] + 1 &&
      z >= from[2] &&
      z <= to[2] + 1,
  );
  return {
    position: round3(placementWorldPoint(placement, local)),
    space: room?.acousticSpace ?? ('outdoor' satisfies AcousticSpace),
  };
};

const trades = (
  s: WorldCompiledSettlement,
  buildings: readonly LitBuilding[],
): readonly WorldSoundZone[] =>
  buildings.flatMap((b): readonly WorldSoundZone[] => {
    const { alias, role } = b.placement;
    const voice =
      role === 'forge' ? FORGE : role === 'inn' ? TAVERN : role === 'chapel' ? CHAPEL : null;
    if (!voice) return [];
    const site = role === 'chapel' ? bellSite(b) : soundSite(b);
    const id = `sound_${s.name}_${alias}`;
    return [{ id, settlement: s.name, building: alias, ...voice, ...site }];
  });

const CENTERPIECE: Readonly<Record<string, WorldSoundLayer>> = {
  fountain: loop('fountain_splash', 0.45, ALWAYS),
  well: occasional('well_bucket', 0.4, levels(1, 0.6, 0.5, 0), [15, 50]),
  hearth: loop('hearth_crackle', 0.4, FIRESIDE),
};

const openAir = (s: WorldCompiledSettlement): readonly WorldSoundZone[] => {
  const v = s.village;
  if (!v) return [];
  const at: Vec3 = round3([v.plazaCenter[0], v.plazaElevation + 1.6, v.plazaCenter[1]]);
  const center = v.props.find((p) => CENTERPIECE[p.kind]);
  const plaza: readonly WorldSoundLayer[] = [
    ...(center ? [CENTERPIECE[center.kind]!] : []),
    ...(v.props.some((p) => p.kind === 'market_stall')
      ? [loop('market_murmur', 0.45, levels(0.3, 1, 0.5, 0))]
      : []),
  ];
  const surroundings: WorldSoundZone = {
    id: `sound_${s.name}_surroundings`,
    settlement: s.name,
    kind: 'surroundings',
    position: at,
    innerRadius: round2(s.radius),
    radius: round2(s.radius * 1.5),
    space: 'outdoor',
    layers: [
      occasional('birdsong', 0.4, levels(1, 0.6, 0.5, 0), [2, 9]),
      loop('crickets', 0.35, levels(0.1, 0, 0.4, 1)),
      loop('night_wind', 0.25, levels(0.3, 0.1, 0.3, 1)),
    ],
  };
  if (plaza.length === 0) return [surroundings];
  return [
    {
      id: `sound_${s.name}_plaza`,
      settlement: s.name,
      kind: 'plaza',
      position: center
        ? round3([center.position[0], center.position[1] + 1, center.position[2]])
        : at,
      innerRadius: round2(Math.max(3, v.plazaRadius * 0.5)),
      radius: round2(v.plazaRadius + 16),
      space: 'outdoor',
      layers: plaza,
    },
    surroundings,
  ];
};

const farmyards = (
  s: WorldCompiledSettlement,
  animals: readonly WorldAnimal[],
): readonly WorldSoundZone[] =>
  [...new Set(animals.map((a) => a.yard))].map((yard) => {
    const herd = animals.filter((a) => a.yard === yard);
    const spots = herd.map((a) => a.loops[0]!.points[0]!);
    const mean = (axis: 0 | 1 | 2): number => spots.reduce((n, p) => n + p[axis], 0) / spots.length;
    const isPoultry = herd[0]!.species === 'chicken';
    return {
      id: `sound_${s.name}_${yard}_animals`,
      settlement: s.name,
      kind: 'farmyard',
      position: round3([mean(0), mean(1) + 0.5, mean(2)]),
      innerRadius: 3,
      radius: isPoultry ? 16 : 28,
      space: 'outdoor',
      layers: [
        isPoultry
          ? occasional('chicken_cluck', 0.35, levels(1, 0.7, 0.5, 0), [2, 10])
          : occasional('livestock_call', 0.5, levels(0.8, 0.6, 0.8, 0.1), [12, 45]),
      ],
    };
  });

export const collectSoundZones = (
  s: WorldCompiledSettlement,
  buildings: readonly LitBuilding[],
  animals: readonly WorldAnimal[],
): readonly WorldSoundZone[] => [...trades(s, buildings), ...openAir(s), ...farmyards(s, animals)];
