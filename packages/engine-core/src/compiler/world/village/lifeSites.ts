import type { SettlementTheme, WorldCompiledSettlement } from '../contract';
import type { ThemeLife } from '../settlementThemes';
import type { BoulevardSection } from './boulevard/contract';

export interface LifeThemes {
  readonly life: ReadonlyMap<SettlementTheme, ThemeLife>;
  readonly boulevard: SettlementTheme;
}

export interface CorridorSite {
  readonly section: BoulevardSection;
  readonly name: string;
  readonly radius: number;
  readonly theme: SettlementTheme;
  readonly placements: WorldCompiledSettlement['placements'];
  readonly corridors: ThemeLife['corridors'];
}

export const lifeSites = (
  settlements: readonly WorldCompiledSettlement[],
  sections: readonly BoulevardSection[],
  themes?: LifeThemes,
): readonly (WorldCompiledSettlement | CorridorSite)[] => {
  if (!themes || !sections.length) return settlements;
  const walls = new Map(settlements.map((s) => [s.boulevardIndex, s]));
  const theme = themes.boulevard;
  const corridors = themes.life.get(theme)!.corridors;
  return [
    ...settlements.filter((s) => s.boulevardIndex === undefined),
    ...sections.map((section, i) => {
      const wall = walls.get(i);
      return {
        section,
        theme,
        corridors,
        radius: wall?.radius ?? section.length / 2,
        name: wall?.name ?? section.name,
        placements: wall?.placements ?? [],
      };
    }),
  ];
};
