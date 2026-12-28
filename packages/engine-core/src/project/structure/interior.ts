import type { AshfoxNamedBlock, AshfoxStatement } from '../program/syntax/blockAst';

import { type Field, fields, sameFields, optional, bool, num, text, failAst } from './grammar';
import {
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
import { parsePlace, parseScatter, numericVector } from './interiorProps';
interface InteriorDraft {
  readonly file: string;
  readonly seq: { count: number };
  dna?: InteriorDnaAst;
  dnaSource?: InteriorRoomOp['dnaSource'];
  architecture?: InteriorArchAst;
  readonly volumes: InteriorVolumeAst[];
  readonly groups: InteriorGroupAst[];
  readonly props: InteriorPropAst[];
  readonly draperies: InteriorDraperyAst[];
  readonly stories: InteriorStoryAst[];
  lighting?: InteriorLightingAst;
  sunShaft?: InteriorSunShaftAst;
}

const PROFILE_KEYS = [
  'floor_pattern',
  'baseboard',
  'wainscot',
  'molding',
  'ceiling',
  'trim_tile',
  'accent_color',
  'strip_light_color',
] as const;

const dnaName = (f: Field) => text({ ...f, span: f.owner, name: 'dna.' + f.name });
const dna = fields({
  arch: dnaName,
  furn: dnaName,
  mood: dnaName,
  organic: ({ value, file, owner }: Field) =>
    typeof value === 'number' && value >= 0 && value <= 1
      ? value
      : failAst(file, owner, 'dna.organic in 0..1', String(value)),
});
const arch = fields(sameFields(PROFILE_KEYS, text));
const lighting = fields({ contact_ao_strength: num });
const sunShaft = fields({
  enabled: bool,
  sun_dir: numericVector,
  intensity: num,
  shaft_length: num,
});
const parseDnaBlock = (stmt: AshfoxNamedBlock, file: string): InteriorDnaAst => {
  const { required, pick } = dna(stmt, file);
  return { arch: required('arch'), ...pick('furn', 'mood', 'organic') };
};
const parseArchBlock = (stmt: AshfoxNamedBlock, file: string): InteriorArchAst => ({
  ...arch(stmt, file).pick(...PROFILE_KEYS),
  source: { file, span: stmt.span },
});
const parseSunShaft = (stmt: AshfoxNamedBlock, file: string): InteriorSunShaftAst => {
  const { pick, values } = sunShaft(stmt, file);
  return {
    ...pick('enabled', 'sun_dir', 'intensity'),
    ...optional('shaft_length_b', values.shaft_length),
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
      d.dnaSource = { file: d.file, span: s.span };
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
    drapery: (s, d) => d.draperies.push(parseDrapery(s, d.file, d.seq)),
    story: (s, d) => d.stories.push(parseStory(s, d.file, d.seq)),
    lighting: (s, d) => {
      if (d.lighting !== undefined) failAst(d.file, s.span, 'single lighting', s.blockKind);
      d.lighting = lighting(s, d.file).pick('contact_ao_strength');
    },
    sun_shaft: (s, d) => {
      if (d.sunShaft !== undefined) failAst(d.file, s.span, 'single sun_shaft', s.blockKind);
      d.sunShaft = parseSunShaft(s, d.file);
    },
  };

const consumeInteriorBlock = (stmt: AshfoxNamedBlock, d: InteriorDraft): void => {
  const fn = BLOCK_DISPATCH[stmt.blockKind];
  if (fn) return fn(stmt, d);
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
    ...(draft.dnaSource ? { dnaSource: draft.dnaSource } : {}),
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
