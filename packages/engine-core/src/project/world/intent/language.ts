/**
 * The world and pack blocks as the language description lists them, taken from the field tables
 * the reader checks, so the card and the schema JSON say what a world accepts.
 */
import type { FieldType, RegisteredSchema } from '@ashfox/internal-contracts';
import { WORLD_PACK_BODIES, WORLD_PACK_KINDS, WORLD_PACK_TABLE } from './packSchema';
import {
  DISTRICT_TABLE,
  WORLD_BLOCK_KINDS,
  WORLD_BLOCK_RULES,
  WORLD_COVER_TABLE,
  WORLD_RIVER_TABLE,
  WORLD_LENS_TABLE,
  WORLD_VOLUME_TABLE,
  fieldsForBlock,
  type WorldBlockKind,
} from './schema';
import type { WorldFieldSpec } from './types';

type Table = Readonly<Record<string, WorldFieldSpec>>;

/** A name of an export of an imported pack, of a block of the same world, or a preset name. */
const refOf = (spec: WorldFieldSpec, inPack: boolean): FieldType => {
  if (spec.packRefs || inPack) return { kind: 'ref', target: 'export' };
  return spec.localRefs ? { kind: 'ref', target: 'local' } : { kind: 'tag' };
};

const typeOf = (spec: WorldFieldSpec, inPack: boolean): FieldType => {
  const range = {
    unit: spec.units?.[0] ?? 'none',
    ...(spec.min === undefined ? {} : { min: spec.min }),
    ...(spec.max === undefined ? {} : { max: spec.max }),
  } as const;
  switch (spec.valueKind) {
    case 'int':
      return { kind: 'number', integer: true, ...range };
    case 'number':
    case 'length':
    case 'height':
    case 'dist':
      return { kind: 'number', ...range };
    case 'size2':
    case 'coord2':
    case 'range':
      return { kind: 'vec2', ...range };
    case 'numberList':
      return { kind: 'list', of: { kind: 'number', ...range }, maxItems: Number.MAX_SAFE_INTEGER };
    case 'coord3':
      return { kind: 'vec3', ...range };
    case 'enum':
      return { kind: 'enum', values: spec.enumValues! };
    case 'enumList':
      return {
        kind: 'list',
        of: { kind: 'enum', values: spec.enumValues! },
        maxItems: spec.enumValues!.length,
      };
    case 'refList':
      if (!spec.localRefs && !spec.packRefs)
        return { kind: 'list', of: { kind: 'tag' }, maxItems: 256 };
      return {
        kind: 'list',
        of: refOf(spec, inPack),
        maxItems: Number.MAX_SAFE_INTEGER,
      };
    default:
      // A field that takes one name or several says so in its help.
      return refOf(spec, inPack);
  }
};

const declaration = (
  id: string,
  doc: string,
  table: Table,
  example: string,
  inPack = false,
): RegisteredSchema => ({
  id,
  doc,
  since: 1,
  kinds: ['world'],
  example,
  fields: Object.fromEntries(
    Object.entries(table).map(([name, spec]) => [
      name,
      {
        type: typeOf(spec, inPack),
        optional: !spec.required,
        ...(spec.defaultText === undefined ? {} : { default: spec.defaultText }),
        doc: spec.needs
          ? `${spec.help} When written, needs ${spec.needs.join(' and ')}.`
          : spec.help,
      },
    ]),
  ),
});

const BLOCK_DOCS: Readonly<Record<WorldBlockKind, string>> = {
  world: 'The world itself: seed, block size, sky and sound.',
  terrain: 'Ground and water from a terrain export.',
  zone: 'A district of a terrain.',
  path: 'A street or track through a zone.',
  plaza: 'An open paved square in a zone.',
  place: 'Buildings on the lots of a zone.',
  at: 'One asset at a fixed world position before procedural fill.',
  populate: 'Props or actors along a path or over a zone.',
  preview: 'A named camera view.',
};

/** `kind name { field = …; }` with the fields that must be written. */
const written = (head: string, table: Table): string => {
  const required = Object.entries(table).flatMap(([name, spec]) =>
    spec.required ? [` ${name} = …;`] : [],
  );
  return `${head} {${required.join('')} }`;
};

export const worldDeclarations = (): readonly RegisteredSchema[] => {
  const blocks = (['world', ...WORLD_BLOCK_KINDS] as const).map((kind) => {
    const table = fieldsForBlock(kind);
    const rules = WORLD_BLOCK_RULES.flatMap((rule) => (rule.kind === kind ? [rule.help] : []));
    const doc = [BLOCK_DOCS[kind], ...rules].join(' ');
    return declaration(kind, doc, table, written(`${kind} name`, table));
  });
  const { terrain, surface, decoration, layer, landform, rule } = WORLD_PACK_TABLE;
  const pack = (id: string, doc: string, table: Table, head: string) =>
    declaration(id, doc, table, written(head, table), true);
  const camera = 'camera { } in a preview: at most one, not with camera = top.';
  // Exports with no block of their own show the form to write.
  const exports = (
    [
      'structure',
      'prop',
      'actor',
      'look',
      'quality',
      'audio',
      'district',
      'terrain_source',
    ] as const
  ).map((kind) => {
    const { forms, help } = WORLD_PACK_KINDS[kind];
    // Without angle brackets, which a Markdown page would read as tags.
    const form = forms.join(' or ').replaceAll(/<([^<>]+)>/gu, '$1');
    const table = kind === 'structure' ? WORLD_PACK_TABLE.structure : {};
    return declaration(`export_${kind}`, `${form}. ${help}`, table, forms[0]!, true);
  });
  // A street kit: each export with the blocks its body takes.
  const kit = (['curve', 'street', 'edge', 'light', 'square'] as const).flatMap((kind) => {
    const { help } = WORLD_PACK_KINDS[kind];
    const own = pack(`export_${kind}`, help, WORLD_PACK_TABLE[kind], `export ${kind} name`);
    const children = Object.entries(WORLD_PACK_BODIES[kind]).map(([word, many]) => {
      const head = many === 'any' || many === 'some' ? `${word} name` : word;
      const doc = `${head} { } in an export ${kind}.`;
      return pack(word, doc, WORLD_PACK_TABLE[word as keyof typeof WORLD_PACK_TABLE], head);
    });
    return [own, ...children];
  });
  return [
    ...blocks,
    declaration(
      'district',
      'Instance in a domain terrain or district. Expand volumes here in written order.',
      DISTRICT_TABLE,
      written('district name', DISTRICT_TABLE),
    ),
    declaration(
      'volume',
      'Ordered density operation in a terrain.',
      WORLD_VOLUME_TABLE,
      written('volume name', WORLD_VOLUME_TABLE),
    ),
    declaration(
      'river',
      'Named channel in a terrain or terrain_source.',
      WORLD_RIVER_TABLE,
      written('river name', WORLD_RIVER_TABLE),
    ),
    declaration(
      'cover',
      'Ordered surface rule in a terrain or terrain_source.',
      WORLD_COVER_TABLE,
      written('cover name', WORLD_COVER_TABLE),
    ),
    declaration('camera', camera, WORLD_LENS_TABLE, 'camera { preset = natural_eye; }'),
    pack('export_terrain', WORLD_PACK_KINDS.terrain.help, terrain, 'export terrain name'),
    pack('landform', 'landform name { } in an export terrain.', landform, 'landform name'),
    pack('export_surface', WORLD_PACK_KINDS.surface.help, surface, 'export surface name'),
    pack('layer', 'layer name { } in an export surface: one material.', layer, 'layer name'),
    pack(
      'decoration',
      'decoration { } in an export surface: small detail.',
      decoration,
      'decoration',
    ),
    ...exports,
    ...kit,
    pack('audio_rule', 'rule name { } in an export audio.', rule, 'rule name'),
  ];
};
