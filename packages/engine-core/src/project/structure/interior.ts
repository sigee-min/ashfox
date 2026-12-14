import { blockSchema } from '@ashfox/internal-contracts';
import { enumField } from '../program/syntax/domainFields';
import type { AshfoxNamedBlock, AshfoxStatement } from '../program/syntax/blockAst';

import type { SourceSpan } from '../source/contract';
import { asBool, asNum, asOptStr, asStr, failAst, attributes, type AttrEntry } from './grammar';
import {
  BASEBOARD_STYLES,
  CEILING_FINISHES,
  CEILING_STYLES,
  FLOOR_PATTERN_STYLES,
  MOLDING_STYLES,
  STYLE_DNA_ARCHES,
  STYLE_DNA_MOODS,
  WAINSCOT_STYLES,
  type InteriorArchAst,
  type InteriorDnaAst,
  type InteriorDraperyAst,
  type InteriorGroupAst,
  type InteriorLightingAst,
  type InteriorPropAst,
  type InteriorRoomOp,
  type InteriorStoryAst,
  type InteriorSunShaftAst,
  type InteriorVolumeAst,
} from './interiorDef';
import {
  parseAlcove,
  parseDrapery,
  parseGroupBlock,
  parseMezzanine,
  parseOpenTruss,
  parsePartition,
  parsePlatformOrSunken,
  parseStory,
} from './interiorItems';
import {
  parsePlace,
  parseScatter,
  readPropFields,
  PROP_KINDS,
  asNumVec3,
  parsePropFromParts,
} from './interiorProps';
const fields = {
  arch: blockSchema(
    'arch',
    [],
    [
      'floor_pattern',
      'baseboard',
      'wainscot',
      'molding',
      'ceiling',
      'ceiling_finish',
      'trim_tile',
      'accent_color',
      'strip_light_color',
    ],
  ),
  lighting: blockSchema('lighting', [], ['contact_ao_strength']),
  sunshaft: blockSchema('sunshaft', [], ['enabled', 'sun_dir', 'intensity', 'shaft_length']),
  dna: blockSchema('dna', [], ['arch', 'furn', 'mood', 'organic']),
};

interface InteriorDraft {
  readonly file: string;
  readonly seq: { count: number };
  dna?: InteriorDnaAst;
  architecture?: InteriorArchAst;
  readonly volumes: InteriorVolumeAst[];
  readonly groups: InteriorGroupAst[];
  readonly props: InteriorPropAst[];
  readonly draperies: InteriorDraperyAst[];
  readonly stories: InteriorStoryAst[];
  lighting?: InteriorLightingAst;
  sunShaft?: InteriorSunShaftAst;
}

const readOptEnum = <T extends string>(
  v: unknown,
  allowed: readonly T[],
  file: string,
  span: SourceSpan,
  label: string,
): T | undefined => {
  if (v === undefined) return undefined;
  if (typeof v !== 'string') return failAst(file, span, label, String(v), allowed);
  return enumField(v, allowed, file, span, label, failAst);
};

const readOptAttrEnum = <T extends string>(
  entry: AttrEntry | undefined,
  allowed: readonly T[],
  file: string,
  span: SourceSpan,
  label: string,
): T | undefined => {
  if (entry === undefined) return undefined;
  const raw = asStr(file, span, entry, label);
  return enumField(raw, allowed, file, entry.span, label, failAst);
};

const parseDnaRecord = (
  raw: Record<string, unknown>,
  file: string,
  span: SourceSpan,
): InteriorDnaAst => {
  const arch = readOptEnum(raw.arch, STYLE_DNA_ARCHES, file, span, 'dna.arch');
  if (!arch) failAst(file, span, 'dna.arch', String(raw.arch), STYLE_DNA_ARCHES);
  const furn = readOptEnum(raw.furn, STYLE_DNA_ARCHES, file, span, 'dna.furn');
  const mood = readOptEnum(raw.mood, STYLE_DNA_MOODS, file, span, 'dna.mood');
  const oRaw = raw.organic;
  const organic =
    oRaw === undefined
      ? undefined
      : typeof oRaw === 'number' && oRaw >= 0 && oRaw <= 1
        ? oRaw
        : failAst(file, span, 'dna.organic in 0..1', String(oRaw));
  return {
    arch: arch!,
    ...(furn ? { furn } : {}),
    ...(mood ? { mood } : {}),
    ...(organic !== undefined ? { organic } : {}),
  };
};

const parseDnaBlock = (stmt: AshfoxNamedBlock, file: string): InteriorDnaAst => {
  const raw: Record<string, unknown> = {};
  for (const [k, entry] of Object.entries(attributes(stmt.block, file, fields.dna)))
    raw[k] = entry.value;
  return parseDnaRecord(raw, file, stmt.span);
};

const parseArchBlock = (stmt: AshfoxNamedBlock, file: string): InteriorArchAst => {
  const attrs = attributes(stmt.block, file, fields.arch);
  const floor_pattern = readOptAttrEnum(
    attrs.floor_pattern,
    FLOOR_PATTERN_STYLES,
    file,
    stmt.span,
    'floor_pattern',
  );
  const baseboard = readOptAttrEnum(
    attrs.baseboard,
    BASEBOARD_STYLES,
    file,
    stmt.span,
    'baseboard',
  );
  const wainscot = readOptAttrEnum(attrs.wainscot, WAINSCOT_STYLES, file, stmt.span, 'wainscot');
  const molding = readOptAttrEnum(attrs.molding, MOLDING_STYLES, file, stmt.span, 'molding');
  const ceiling = readOptAttrEnum(attrs.ceiling, CEILING_STYLES, file, stmt.span, 'ceiling');
  const ceiling_finish = readOptAttrEnum(
    attrs.ceiling_finish,
    CEILING_FINISHES,
    file,
    stmt.span,
    'ceiling_finish',
  );
  const trim_tile = asOptStr(file, stmt.span, attrs.trim_tile, 'trim_tile');
  const accent_color = asOptStr(file, stmt.span, attrs.accent_color, 'accent_color');
  const strip_light_color = asOptStr(file, stmt.span, attrs.strip_light_color, 'strip_light_color');
  return {
    ...(floor_pattern ? { floor_pattern } : {}),
    ...(baseboard ? { baseboard } : {}),
    ...(wainscot ? { wainscot } : {}),
    ...(molding ? { molding } : {}),
    ...(ceiling ? { ceiling } : {}),
    ...(ceiling_finish ? { ceiling_finish } : {}),
    ...(trim_tile ? { trim_tile } : {}),
    ...(accent_color ? { accent_color } : {}),
    ...(strip_light_color ? { strip_light_color } : {}),
  };
};

const parseLighting = (stmt: AshfoxNamedBlock, file: string): InteriorLightingAst => {
  const attrs = attributes(stmt.block, file, fields.lighting);
  return {
    ...(attrs.contact_ao_strength
      ? {
          contact_ao_strength: asNum(
            file,
            stmt.span,
            attrs.contact_ao_strength,
            'contact_ao_strength',
          ),
        }
      : {}),
  };
};

const parseSunShaft = (stmt: AshfoxNamedBlock, file: string): InteriorSunShaftAst => {
  const attrs = attributes(stmt.block, file, fields.sunshaft);
  return {
    ...(attrs.enabled ? { enabled: asBool(file, stmt.span, attrs.enabled, 'enabled') } : {}),
    ...(attrs.sun_dir ? { sun_dir: asNumVec3(file, stmt.span, attrs.sun_dir, 'sun_dir') } : {}),
    ...(attrs.intensity ? { intensity: asNum(file, stmt.span, attrs.intensity, 'intensity') } : {}),
    ...(attrs.shaft_length
      ? { shaft_length_b: asNum(file, stmt.span, attrs.shaft_length, 'shaft_length') }
      : {}),
  };
};

const BLOCK_DISPATCH: Readonly<Record<string, (stmt: AshfoxNamedBlock, d: InteriorDraft) => void>> =
  {
    place: (s, d) => {
      d.props.push(parsePlace(s, d.file, d.seq));
    },
    scatter: (s, d) => {
      d.props.push(parseScatter(s, d.file, d.seq));
    },
    dna: (s, d) => {
      if (d.dna !== undefined) failAst(d.file, s.span, 'single dna', s.blockKind);
      d.dna = parseDnaBlock(s, d.file);
    },
    architecture: (s, d) => {
      if (d.architecture !== undefined) failAst(d.file, s.span, 'single architecture', s.blockKind);
      d.architecture = parseArchBlock(s, d.file);
    },
    platform: (s, d) => d.volumes.push(parsePlatformOrSunken(s, d.file, d.seq)),
    sunken: (s, d) => d.volumes.push(parsePlatformOrSunken(s, d.file, d.seq)),
    mezzanine: (s, d) => d.volumes.push(parseMezzanine(s, d.file, d.seq)),
    open_truss: (s, d) => d.volumes.push(parseOpenTruss(s, d.file, d.seq)),
    alcove: (s, d) => d.volumes.push(parseAlcove(s, d.file, d.seq)),
    partition: (s, d) => d.volumes.push(parsePartition(s, d.file, d.seq)),
    wall_line: (s, d) => d.groups.push(parseGroupBlock(s, d.file, d.seq)),
    centerpiece: (s, d) => d.groups.push(parseGroupBlock(s, d.file, d.seq)),
    corner: (s, d) => d.groups.push(parseGroupBlock(s, d.file, d.seq)),
    drapery: (s, d) => d.draperies.push(parseDrapery(s, d.file, d.seq)),
    story: (s, d) => d.stories.push(parseStory(s, d.file, d.seq)),
    lighting: (s, d) => {
      if (d.lighting !== undefined) failAst(d.file, s.span, 'single lighting', s.blockKind);
      d.lighting = parseLighting(s, d.file);
    },
    sun_shaft: (s, d) => {
      if (d.sunShaft !== undefined) failAst(d.file, s.span, 'single sun_shaft', s.blockKind);
      d.sunShaft = parseSunShaft(s, d.file);
    },
  };

const consumeInteriorBlock = (stmt: AshfoxNamedBlock, d: InteriorDraft): void => {
  const fn = BLOCK_DISPATCH[stmt.blockKind];
  if (fn) return fn(stmt, d);
  if (PROP_KINDS.has(stmt.blockKind)) {
    d.props.push(
      parsePropFromParts(
        stmt.blockKind,
        stmt.name,
        readPropFields(stmt, d.file),
        d.file,
        stmt.span,
        d.seq,
      ),
    );
    return;
  }
  failAst(d.file, stmt.span, 'interior directive', stmt.blockKind, Object.keys(BLOCK_DISPATCH));
};

const consumeInteriorStmt = (stmt: AshfoxStatement, d: InteriorDraft): void => {
  if (stmt.kind === 'named-block') return consumeInteriorBlock(stmt, d);
  failAst(d.file, stmt.span, 'interior block', stmt.kind);
};

/** Parses an ashfox 1 interior block nested inside a room into closed AST data. */
export const parseInteriorOp = (
  stmt: AshfoxNamedBlock,
  file: string,
  roomName: string,
): InteriorRoomOp => {
  if (stmt.name !== null) {
    failAst(file, stmt.span, 'interior { ... } inside room', `interior ${stmt.name}`);
  }
  const draft: InteriorDraft = {
    file,
    seq: { count: 0 },
    volumes: [],
    groups: [],
    props: [],
    draperies: [],
    stories: [],
  };
  for (const child of stmt.block.statements) consumeInteriorStmt(child, draft);
  return {
    op: 'interior',
    room: roomName,
    ...(draft.dna ? { dna: draft.dna } : {}),
    ...(draft.architecture ? { architecture: draft.architecture } : {}),
    volumes: draft.volumes,
    groups: draft.groups,
    props: draft.props,
    draperies: draft.draperies,
    stories: draft.stories,
    ...(draft.lighting ? { lighting: draft.lighting } : {}),
    ...(draft.sunShaft ? { sunShaft: draft.sunShaft } : {}),
  };
};
