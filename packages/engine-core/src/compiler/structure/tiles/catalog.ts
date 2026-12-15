import { readTrimProfiles, type TrimLibrary } from '../trim/trimProfile';
import { tagMatcher } from '../../assets/tagQuery';
import type { RecordEntry, RecordRegistry } from '../../../project/stdlib/records';
import { SourceFailureError } from '../../../project/source/failure';
import { resolveSurfaces, type WorldSurface } from '../../surface/surfaces';
import { surfaceOf } from '../../surface/surfaceLookup';
import type { BlockId } from '../../../project/structure/block';

export type BlockRecord = RecordEntry<'block'>;
export type BlockCatalog = ReadonlyMap<BlockId, BlockRecord>;
export type BuildingTraits = {
  readonly activities?: readonly string[];
  readonly tags: readonly string[];
  readonly policy?: RecordEntry<'structure_audit'>['value'];
};
export interface StructureCatalog {
  readonly trim: TrimLibrary;
  readonly mood: (id: string, file: string) => RecordEntry<'interior_mood'>['value'];
  readonly styles: ReadonlyMap<string, RecordEntry<'structure_style'>['value']>;
  readonly moods: readonly string[];
  readonly defaultInterior: string | undefined;
  readonly style: (id: string) => RecordEntry<'structure_style'>['value'];
  readonly vignette: (id: string, file: string) => RecordEntry<'vignette'>['value'];
  readonly building: (tags: readonly string[]) => BuildingTraits;
  readonly profiles?: ReadonlyMap<string, import('../../assets/contract').AssetProfile>;
  readonly surfaces: readonly WorldSurface[];
  readonly blocks: BlockCatalog;
}

const validate = ({ file, id, value }: BlockRecord) => {
  const fail = (message: string): never => {
    throw new SourceFailureError([{ file, code: 'block.invalid', message: id + ' ' + message }]);
  };
  if (id === 'air') fail('is reserved.');
  if ((value.form === 'boxes') !== value.boxes.length > 0)
    fail('requires a non-empty box list exactly for form boxes.');
  if (
    Boolean(value.alternate) !== Boolean(value.alternate_boxes.length) ||
    (value.alternate && value.form !== 'boxes')
  )
    fail('needs matching alternate boxes and selector.');
  for (const box of [...value.boxes, ...value.alternate_boxes]) {
    if (box.from.some((n, i) => n < 0 || n >= box.to[i]! || box.to[i]! > 16))
      fail('has an invalid box extent.');
    if (box.trim && box.surface) fail('cannot override both trim and surface.');
  }
};

const validateVignette = ({ file, id, value }: RecordEntry<'vignette'>) => {
  const names = new Set<string>();
  if (!value.parts.length)
    throw new SourceFailureError([
      { file, code: 'vignette.invalid', message: id + ' needs parts.' },
    ]);
  for (const part of value.parts) {
    if (
      names.has(part.name) ||
      Boolean(part.role) === Boolean(part.surface) ||
      (part.tint && part.glow) ||
      part.from.some((n, i) => n >= part.to[i]!)
    )
      throw new SourceFailureError([
        { file, code: 'vignette.invalid', message: id + ' invalid part ' + part.name },
      ]);
    names.add(part.name);
  }
};

const interiorStyles = (records: RecordRegistry) => {
  const styles = new Map<string, RecordEntry<'structure_style'>['value']>();
  let defaultInterior: string | undefined;
  for (const { file, value } of records.all('structure_style')) {
    const key = value.architecture;
    if (styles.has(key) || (value.default_interior && defaultInterior))
      throw new SourceFailureError([
        { file, code: 'style.duplicate', message: 'Duplicate architecture or default ' + key },
      ]);
    records.get('interior_mood', { id: value.mood, file });
    if (value.default_interior) defaultInterior = key;
    styles.set(key, value);
  }
  const roomProfiles = Object.fromEntries(
    [...styles].map(([id, style]) => [id, style.trim_profile]),
  );
  const trim = readTrimProfiles(
    records,
    defaultInterior && roomProfiles[defaultInterior],
    Object.freeze(roomProfiles),
  );
  for (const { value, file } of records.all('structure_style')) {
    if (!Object.hasOwn(trim.profiles, value.trim_profile))
      throw new SourceFailureError([
        { file, code: 'style.unknown-trim', message: 'Unknown trim profile ' + value.trim_profile },
      ]);
  }
  return {
    trim,
    styles,
    defaultInterior,
    moods: records.all('interior_mood').map((r) => r.id),
    style(id: string) {
      const record = styles.get(id);
      if (!record)
        throw new SourceFailureError([
          { file: id, code: 'style.unknown', message: 'Unknown architecture ' + id },
        ]);
      return record;
    },
  };
};

export const resolveStructureCatalog = (records: RecordRegistry): StructureCatalog => {
  const surfaces = resolveSurfaces(records);
  const blocks = new Map<BlockId, BlockRecord>();
  for (const record of records.all('block')) {
    validate(record);
    const { file, value } = record;
    const id = value.palette_key ?? record.id;
    if (id === 'air' || blocks.has(id))
      throw new SourceFailureError([
        { file, code: 'block.invalid', message: 'Duplicate or reserved block ' + id },
      ]);
    const tile = (ref: string) => {
      if (ref.includes('.')) return records.get('surface', { file, id: ref }).id;
      surfaceOf({ id: file, surfaces }, ref);
      return ref;
    };
    blocks.set(id, { ...record, id, value: { ...value, surface: tile(value.surface) } });
  }
  indexDefaults(blocks);
  for (const entry of records.all('vignette')) validateVignette(entry);
  const rules = records
    .all('structure_audit')
    .map(({ value }) => ({
      value,
      match: tagMatcher(value.query),
      specificity:
        value.query.all.length + value.query.none.length + Number(value.query.any.length > 0),
    }))
    .sort((a, b) => b.specificity - a.specificity);
  return {
    surfaces,
    blocks,
    mood: (id, file) => records.get('interior_mood', { id, file }).value,
    ...interiorStyles(records),
    vignette: (id, file) => records.get('vignette', { id, file }).value,
    building(tags) {
      const policy = rules.find((rule) => rule.match(tags))?.value;
      return { tags, ...(policy ? { policy } : {}) };
    },
  };
};

const roleIndex = new WeakMap<BlockCatalog, ReadonlyMap<string, BlockRecord>>();
const indexDefaults = (blocks: BlockCatalog) => {
  const roles = new Map<string, BlockRecord>();
  for (const record of blocks.values()) {
    for (const role of record.value.defaults) {
      if (roles.has(role))
        throw new SourceFailureError([
          { file: record.file, code: 'block.invalid', message: 'Duplicate block default ' + role },
        ]);
      roles.set(role, record);
    }
  }
  roleIndex.set(blocks, roles);
  return roles;
};
export const defaultBlock = (
  blocks: BlockCatalog,
  role: string,
): import('../../../project/structure/block').BlockState => {
  const record = (roleIndex.get(blocks) ?? indexDefaults(blocks)).get(role);
  if (!record) throw new Error('Missing default block for ' + role);
  return { block: record.id };
};
