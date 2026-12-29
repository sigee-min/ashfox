import {
  createArtDirectionContract,
  readArtDirectionContract,
  type ArtDirectionRgb,
  type ArtDirectionContract,
  ART_DIRECTION_BAND_ORDER,
  STOCK_ART_TARGETS,
  linearLuminance,
} from '../../../../library/sdk/spec/artDirection';
import type { RecordRegistry } from '../../project/stdlib/records';
import { SourceFailureError } from '../../project/source/failure';

function checkPaletteTargets(art: ArtDirectionContract, warnings: string[]): void {
  const t = STOCK_ART_TARGETS;
  for (const mat of art.palette) {
    if (mat.metallic < 1 && mat.surfaceState !== 'glass' && mat.surfaceState !== 'water') {
      if (
        mat.albedoLinear.some(
          (v) => v < t.nonmetalAlbedoMin || v * (1 - mat.metallic) > t.nonmetalAlbedoMax,
        )
      )
        warnings.push(mat.id + '.albedoLinear outside target');
      const min = mat.surfaceState === 'dry' ? t.dryRoughnessMin : t.wetRoughnessMin;
      if (mat.metallic === 0 && (mat.roughness < min || mat.roughness > t.dryRoughnessMax))
        warnings.push(mat.id + '.roughness outside target');
    }
    if (mat.band) {
      const { min, max } = art.luminanceBands[mat.band];
      const y = linearLuminance(mat.albedoLinear);
      if (y < min * (1 - art.luminanceTolerance) || y > max * (1 + art.luminanceTolerance))
        warnings.push(mat.id + ' luminance outside ' + mat.band);
    }
  }
}

export function artPolicyDiagnostics(art: ArtDirectionContract): string[] {
  const t = STOCK_ART_TARGETS;
  const warnings: string[] = [];
  if (art.atmosphere.clearAirM < t.clearAirMinM)
    warnings.push(`atmosphere.clearAirM below ${t.clearAirMinM} m`);
  if (
    art.luminanceTolerance < t.luminanceToleranceMin ||
    art.luminanceTolerance > t.luminanceToleranceMax
  )
    warnings.push('luminanceTolerance outside target');
  let previous = 0;
  for (const id of ART_DIRECTION_BAND_ORDER) {
    const band = art.luminanceBands[id];
    if (band.min < previous) warnings.push(`luminanceBands.${id} out of order`);
    previous = band.max;
  }
  checkPaletteTargets(art, warnings);
  return warnings;
}
export const resolveArtDirection = (records: RecordRegistry, clearAirM?: number) => {
  const rows = [...records.all('palette_material')].sort((a, b) =>
    a.file === b.file ? a.span!.start.offset - b.span!.start.offset : a.file < b.file ? -1 : 1,
  );
  const snow = rows.filter(({ value }) => value.snow);
  if (snow.length !== 1)
    throw new SourceFailureError([
      {
        file: snow[0]?.file ?? rows[0]?.file ?? '',
        code: 'palette.snow',
        message: 'A world requires exactly one deposited snow material.',
      },
    ]);
  const palette = rows.map((row, index) => {
    const v = row.value;
    return {
      id: records.binding(row),
      index,
      band: v.band ?? null,
      areaClass: v.area,
      surfaceState: v.state,
      albedoLinear: v.albedo as ArtDirectionRgb,
      roughness: v.roughness,
      metallic: v.metallic,
      coat: v.coat,
      alpha: v.alpha,
      emissionLinear: (v.emission ?? [0, 0, 0]) as ArtDirectionRgb,
      ior: v.ior,
      transmission: v.transmission,
    };
  });
  const art = createArtDirectionContract(palette);
  return {
    artDirection: readArtDirectionContract({
      ...art,
      atmosphere: { ...art.atmosphere, clearAirM: clearAirM ?? art.atmosphere.clearAirM },
    }),
    snowMaterial: rows.indexOf(snow[0]!),
  };
};
