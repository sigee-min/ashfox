import {
  createArtDirectionContract,
  readArtDirectionContract,
  type ArtDirectionRgb,
} from '../../../../library/sdk/spec/artDirection';
import type { RecordRegistry } from '../../project/stdlib/records';
import { SourceFailureError } from '../../project/source/failure';

export const resolveArtDirection = (records: RecordRegistry) => {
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
  return {
    artDirection: readArtDirectionContract(createArtDirectionContract(palette)),
    snowMaterial: rows.indexOf(snow[0]!),
  };
};
