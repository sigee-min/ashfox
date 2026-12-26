import { schemas, readFields } from '../syntax/modelReader';
import type { SourceSpan } from '../../source/contract';
import type {
  AssetAssemblyConnect,
  AssetAssemblyDecl,
  AssetMotionBinding,
  AssetAssemblyUse,
  AssetHitzoneDecl,
  AssetParamSetDecl,
  AssetQualifiedName,
  AssetPropertyDecl,
  AssetSettingsDecl,
  AssetVariantDecl,
} from './contract';
import {
  join,
  propertyValue,
  qualifiedFromName,
  readBraced,
  readNamedAssignment,
  readProperties,
  readProperty,
  type AssetReader,
} from './parserSupport';

const readAssemblyUse = (reader: AssetReader): AssetAssemblyUse => {
  const start = reader.expectWord('use', 'Expected use.');
  const first = reader.qualified('Expected component or instance name.');
  const parameterSets: AssetParamSetDecl[] = [];
  const component = reader.match(':') ? reader.qualified('Expected component name.') : first;
  const id = first.segments[first.segments.length - 1]!;
  let endSpan = reader.prevSpan();
  if (reader.check('{')) {
    const close = readBraced(reader, 'component bindings', () => {
      if (reader.assignment()) {
        const property = readProperty(reader);
        parameterSets.push(
          Object.freeze({
            kind: 'param-set',
            id: property.name,
            value: property.value,
            span: property.span,
          }),
        );
      } else reader.scopeError('asset component use');
    });
    endSpan = reader.match(';') ? reader.prevSpan() : close.span;
  } else {
    reader.finish();
    endSpan = reader.prevSpan();
  }
  readFields(
    reader,
    schemas.use,
    parameterSets,
    start.span,
    'invalid-property',
    'duplicate-parameter-set',
  );
  return Object.freeze({
    kind: 'use',
    component,
    id,
    parameterSets: Object.freeze(parameterSets),
    span: join(start.span, endSpan),
  });
};

const readConnect = (reader: AssetReader): AssetAssemblyConnect => {
  const start = reader.expectWord('connect', 'Expected connect.');
  const from = reader.qualified('Expected a source socket path.');
  reader.expect('->', 'Expected -> in a socket connection.');
  const to = reader.qualified('Expected a target socket path.');
  reader.finish();
  readFields(
    reader,
    schemas.connect,
    Object.entries({ from, to }).map(([name, ref]) => ({
      name,
      span: ref.span,
      value: bindingName(ref),
    })),
    start.span,
  );
  return Object.freeze({
    kind: 'connect',
    from,
    to,
    span: join(start.span, to.span),
  });
};

const readSettings = (reader: AssetReader): AssetSettingsDecl => {
  const start = reader.expectWord('settings', 'Expected settings.');
  const values = readProperties(reader, 'asset settings');
  const { forward = null, profile = null } = readFields(
    reader,
    schemas.settings,
    values,
    start.span,
  );
  const density = propertyValue(values, 'density') ?? null;
  const crowd = propertyValue(values, 'crowd') ?? null;
  const crowdFps = propertyValue(values, 'crowd_fps') ?? null;
  return Object.freeze({
    kind: 'settings',
    density,
    forward,
    profile,
    ...(crowd !== null ? { crowd } : {}),
    ...(crowdFps !== null ? { crowdFps } : {}),
    span: join(start.span, reader.blockEnd()),
  });
};

interface IndexedEntries<T> {
  readonly ids: Set<string>;
  readonly items: T[];
}

interface AssemblyState {
  settings: AssetSettingsDecl | null;
  settingsSeen: boolean;
  skeleton: AssetQualifiedName | null;
  readonly bindings: Omit<AssetPropertyDecl, 'kind'>[];
  readonly motions: AssetMotionBinding[];
  readonly uses: AssetAssemblyUse[];
  readonly connections: AssetAssemblyConnect[];
  readonly variants: IndexedEntries<AssetVariantDecl>;
  readonly hitzones: IndexedEntries<AssetHitzoneDecl>;
}

export const createAssemblyState = (): AssemblyState => ({
  settings: null,
  settingsSeen: false,
  skeleton: null,
  bindings: [],
  motions: [],
  uses: [],
  connections: [],
  variants: { ids: new Set(), items: [] },
  hitzones: { ids: new Set(), items: [] },
});

const readVariant = (reader: AssetReader): AssetVariantDecl => {
  const start = reader.expectWord('variant', 'Expected variant.');
  const id = reader.id('Expected variant name.');
  const properties = readProperties(reader, 'asset variant');
  readFields(reader, schemas.variant, properties, id.span);
  return Object.freeze({
    kind: 'variant',
    id: id.value,
    properties: Object.freeze(properties),
    span: join(start.span, reader.blockEnd()),
  });
};

const readHitzone = (reader: AssetReader): AssetHitzoneDecl => {
  const start = reader.expectWord('hitzone', 'Expected hitzone.');
  const id = reader.id('Expected hitzone name.');
  const values = readProperties(reader, 'asset hitzone');
  const { bone, shape = 'box', tag = null } = readFields(reader, schemas.hitzone, values, id.span);
  return Object.freeze({
    kind: 'hitzone',
    id: id.value,
    bone: qualifiedFromName(bone ?? null, propertyValue(values, 'bone')?.span ?? id.span),
    shape,
    multiplier: propertyValue(values, 'multiplier') ?? null,
    tag,
    span: join(start.span, reader.blockEnd()),
  });
};

const readNamedAssignmentAfterAction = (reader: AssetReader) => {
  reader.expect('=', 'Expected = before motion reference.');
  return reader.qualified('Expected motion reference.');
};

const readMotionsAssignment = (reader: AssetReader): readonly AssetMotionBinding[] => {
  reader.expectWord('motions', 'Expected motions.');
  reader.expect('=', 'Expected = after motions.');
  reader.expect('[', 'Expected [ to begin motions list.');
  const motions: AssetMotionBinding[] = [];
  while (!reader.check(']') && !reader.end()) {
    const action = reader.id('Expected action.');
    const role = reader.match(':') ? reader.id('Expected motion purpose.') : undefined;
    const purpose = schemas.motion.fields.purpose.type.values.find((v) => v === role?.value);
    if (role && !purpose) reader.fail('asset.invalid-purpose', 'Unknown motion purpose.', role);
    const binding = !role || reader.check('=') ? readNamedAssignmentAfterAction(reader) : undefined;
    motions.push({
      action: action.value,
      purpose,
      binding,
      span: join(action.span, reader.prevSpan()),
    });
    if (!reader.match(',')) break;
  }
  if (!motions.length) reader.fail('asset.missing-action', 'Expected a motion action.');
  reader.expect(']', 'Expected ] to close motions list.');
  reader.finish();
  return Object.freeze(motions);
};

const readUniqueIdEntry = <T extends { readonly id: string; readonly span: SourceSpan }>(
  { ids, items }: IndexedEntries<T>,
  readFn: (reader: AssetReader) => T,
  reader: AssetReader,
  code: string,
  label: string,
): void => {
  const item = readFn(reader);
  if (ids.has(item.id)) {
    reader.failSpan(code, `${label} "${item.id}" is declared more than once.`, item.span);
  }
  ids.add(item.id);
  items.push(item);
};

const bindingName = (ref: AssetQualifiedName) => ({
  kind: 'name' as const,
  value: ref.segments.join('.'),
  span: ref.span,
});
const readAssemblyHeaderEntry = (reader: AssetReader, state: AssemblyState): boolean => {
  if (reader.checkWord('settings')) {
    if (state.settingsSeen) {
      reader.failSpan(
        'asset.duplicate-settings',
        'An asset may contain only one settings block.',
        reader.current().span,
      );
    }
    state.settingsSeen = true;
    state.settings = readSettings(reader);
    return true;
  }
  if (reader.checkWord('skeleton')) {
    const ref = readNamedAssignment(reader, 'skeleton');
    state.skeleton = ref;
    state.bindings.push({ name: 'skeleton', value: bindingName(ref), span: ref.span });
    return true;
  }
  if (reader.checkWord('motions')) {
    const start = reader.current();
    const motions = readMotionsAssignment(reader);
    const span = join(start.span, reader.prevSpan());
    state.bindings.push({
      name: 'motions',
      value: {
        kind: 'vector',
        values: motions.map(({ action, span }) => ({ kind: 'name' as const, value: action, span })),
        span,
      },
      span,
    });
    state.motions.push(...motions);
    return true;
  }
  return false;
};

export const readAssemblyEntry = (reader: AssetReader, state: AssemblyState): void => {
  if (readAssemblyHeaderEntry(reader, state)) return;
  if (reader.checkWord('use')) {
    state.uses.push(readAssemblyUse(reader));
    return;
  }
  if (reader.checkWord('connect')) {
    state.connections.push(readConnect(reader));
    return;
  }
  if (reader.checkWord('variant')) {
    readUniqueIdEntry(state.variants, readVariant, reader, 'asset.duplicate-variant', 'Variant');
    return;
  }
  if (reader.checkWord('hitzone')) {
    readUniqueIdEntry(state.hitzones, readHitzone, reader, 'asset.duplicate-hitzone', 'Hitzone');
    return;
  }
  reader.scopeError('model');
};

export const buildAssemblyDecl = (
  reader: AssetReader,
  id: string,
  exported: boolean,
  state: AssemblyState,
  span: SourceSpan,
): AssetAssemblyDecl => {
  readFields(reader, schemas.assembly, state.bindings, span);
  return Object.freeze({
    kind: 'asset',
    exported,
    id,
    settings: state.settings,
    skeleton: state.skeleton,
    motions: Object.freeze(state.motions),
    uses: Object.freeze(state.uses),
    connections: Object.freeze(state.connections),
    ...(state.variants.items.length > 0 ? { variants: Object.freeze(state.variants.items) } : {}),
    ...(state.hitzones.items.length > 0 ? { hitzones: Object.freeze(state.hitzones.items) } : {}),
    span,
  });
};
