import { schemas, readFields, choice } from '../syntax/modelReader';
import { parseGeometryPayload } from './geometry';
import type {
  AssetComponentDecl,
  AssetComponentJointBind,
  AssetComponentParamDecl,
  AssetComponentSocketBind,
  AssetFrameDecl,
  AssetGeometryPayload,
  AssetPortDecl,
} from './contract';
import {
  join,
  readBraced,
  readProperty,
  readSingleEntry,
  readUniqueFrame,
  type AssetReader,
  type Token,
} from './parserSupport';

const readPortCapacity = (
  reader: AssetReader,
  direction: AssetPortDecl['direction'],
  domain: AssetPortDecl['domain'],
  id: Token,
): { readonly capacity: AssetPortDecl['capacity']; readonly terminated: boolean } => {
  if (!reader.checkWord('capacity')) {
    if (domain === 'socket' && direction === 'provides')
      readFields(reader, schemas.provided, [], id.span);
    return { capacity: null, terminated: false };
  }
  const property = readProperty(reader);

  if (domain !== 'socket' || direction !== 'provides') {
    reader.failSpan(
      'asset.invalid-socket-capacity',
      'Only provided socket ports may declare capacity.',
      property.span,
    );
    return { capacity: null, terminated: true };
  }
  const { capacity = null } = readFields(reader, schemas.provided, [property], id.span);
  return { capacity, terminated: true };
};

const readPort = (reader: AssetReader, direction: AssetPortDecl['direction']): AssetPortDecl => {
  const start = reader.take();
  const domainToken = reader.id('Expected a port domain.');
  const domain = choice(reader, schemas.port, 'domain', domainToken);
  const id = reader.id('Expected a port name.');
  reader.expect(':', 'Expected : and a port type.');
  const type = reader.qualified('Expected a port type name.');
  const { capacity, terminated } = readPortCapacity(reader, direction, domain, id);
  if (!terminated) reader.finish();
  return Object.freeze({
    kind: 'port',
    direction,
    domain,
    id: id.value,
    type,
    capacity,
    span: join(start.span, type.span),
  });
};

const readParamDecl = (reader: AssetReader): AssetComponentParamDecl => {
  const start = reader.expectWord('param', 'Expected param in component parameter declaration.');
  const id = reader.id('Expected a component parameter name.');
  reader.expect(':', 'Component parameters require a closed type.');
  const type = reader.valueType();
  const defaultValue = reader.match('=') ? reader.expression() : null;
  return Object.freeze({
    kind: 'component-param',
    id: id.value,
    type,
    defaultValue,
    span: join(start.span, defaultValue?.span ?? id.span),
  });
};

const readComponentParam = (reader: AssetReader): AssetComponentParamDecl => {
  const param = readParamDecl(reader);
  reader.finish();
  return param;
};

const readHeaderParams = (reader: AssetReader, state: ComponentState): void => {
  if (!reader.match('(')) return;
  while (!reader.check(')') && !reader.end()) {
    state.parameters.push(readParamDecl(reader));
    if (!reader.match(',')) break;
  }
  reader.expect(')', 'Expected ) to close component parameter list.');
};

const readComponentJointBind = (reader: AssetReader): AssetComponentJointBind => {
  const start = reader.expectWord('bind', 'Expected bind.');
  reader.expectWord('bone', 'Component bindings use bind bone <geometry-name> to <rig-joint>.');
  const geometryBone = reader.id('Expected a geometry bone name.');
  reader.expectWord('to', 'Expected to in a component joint binding.');
  const rigJoint = reader.qualified('Expected a rig joint name.');
  reader.finish();
  return Object.freeze({
    kind: 'component-joint-bind',
    geometryBone: geometryBone.value,
    rigJoint,
    span: join(start.span, rigJoint.span),
  });
};

const readComponentSocketBind = (reader: AssetReader): AssetComponentSocketBind => {
  const start = reader.expectWord('bind', 'Expected bind.');
  reader.expectWord('socket', 'Expected socket after bind.');
  const port = reader.id('Expected a socket port name.');
  reader.expectWord('to', 'Expected to in a component socket binding.');
  reader.expectWord('bone', 'Component socket bindings target a geometry bone.');
  const geometryBone = reader.id('Expected a geometry bone name.');
  let frame: AssetFrameDecl | null = null;
  const close = readBraced(reader, 'a component socket binding', () => {
    if (reader.checkWord('frame')) frame = readUniqueFrame(reader, frame);
    else reader.scopeError('component socket binding');
  });
  return Object.freeze({
    kind: 'component-socket-bind',
    port: port.value,
    geometryBone: geometryBone.value,
    frame,
    span: join(start.span, close.span),
  });
};

interface ComponentState {
  readonly parameters: AssetComponentParamDecl[];
  readonly ports: AssetPortDecl[];
  readonly jointBindings: AssetComponentJointBind[];
  readonly socketBindings: AssetComponentSocketBind[];
  geometry: AssetGeometryPayload | null;
}

const readComponentEntry = (reader: AssetReader, state: ComponentState): void => {
  if (reader.checkWord('param')) state.parameters.push(readComponentParam(reader));
  else if (reader.checkWord('requires')) state.ports.push(readPort(reader, 'requires'));
  else if (reader.checkWord('provides')) state.ports.push(readPort(reader, 'provides'));
  else if (reader.checkWord('bind')) {
    if (reader.nextIsWord('socket')) state.socketBindings.push(readComponentSocketBind(reader));
    else state.jointBindings.push(readComponentJointBind(reader));
  } else if (reader.checkWord('geometry')) {
    state.geometry = readSingleEntry(
      reader,
      state.geometry,
      'asset.duplicate-geometry',
      'A component may contain only one geometry block.',
      () => parseGeometryPayload(reader, reader.take()),
    );
  } else reader.scopeError('component');
};

export const parseComponent = (reader: AssetReader, exported: boolean): AssetComponentDecl => {
  const start = reader.expectWord('component', 'Expected component.');
  const id = reader.id('Expected component name.');
  const state: ComponentState = {
    parameters: [],
    ports: [],
    jointBindings: [],
    socketBindings: [],
    geometry: null,
  };
  readHeaderParams(reader, state);
  const close = readBraced(reader, 'a component', () => readComponentEntry(reader, state));
  return Object.freeze({
    kind: 'component',
    exported,
    id: id.value,
    parameters: Object.freeze(state.parameters),
    ports: Object.freeze(state.ports),
    jointBindings: Object.freeze(state.jointBindings),
    socketBindings: Object.freeze(state.socketBindings),
    geometry:
      state.geometry ??
      Object.freeze({ kind: 'geometry', statements: Object.freeze([]), span: close.span }),
    span: join(start.span, close.span),
  });
};
