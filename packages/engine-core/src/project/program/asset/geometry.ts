import { freeze } from '../../../immutable';
import { join, readBraced, readProperty, type AssetReader, type Token } from './parserSupport';
import type {
  AssetGeometryBlock,
  AssetGeometryPayload,
  AssetGeometrySurfaceBind,
  AssetGeometryStatement,
} from './contract';
import { geometryKinds, isSlotVariant } from './geometryKinds';
import { declarationSchemas } from '../syntax/schemas';
import { namedFields, readFields } from '../syntax/modelReader';

const readGeometrySurfaceBinding = (reader: AssetReader): AssetGeometrySurfaceBind => {
  const start = reader.expectWord('surface', 'Expected surface.');
  reader.expect('=', 'Expected = in a surface chart binding.');
  const surfacePort = reader.id('Expected a surface port name.');
  reader.expect('.', 'Surface chart bindings require <surface-port>.<chart>.');
  const chart = reader.id('Expected a surface chart name.');
  reader.finish();
  return Object.freeze({
    kind: 'geometry-surface-bind',
    surfacePort: surfacePort.value,
    chart: chart.value,
    span: join(start.span, chart.span),
  });
};

const statements = (reader: AssetReader) => {
  const items: AssetGeometryStatement[] = [];
  const close = readBraced(reader, 'geometry', () => {
    const token = reader.current();
    if (reader.checkWord('surface')) items.push(readGeometrySurfaceBinding(reader));
    else if (reader.assignment())
      items.push(freeze({ ...readProperty(reader), kind: 'geometry-property' as const }));
    else if (token.kind === 'identifier' && Object.hasOwn(geometryKinds, token.value))
      items.push(block(reader));
    else {
      reader.fail('asset.invalid-geometry-scope', 'Expected a geometry node or property.');
      reader.recover();
    }
  });
  return { statements: freeze(items), close };
};

const block = (reader: AssetReader): AssetGeometryBlock => {
  const start = reader.take();
  const keyword = start.value as AssetGeometryBlock['keyword'];
  const id = reader.id('Expected a geometry node name.').value;
  const body = statements(reader);
  const props = body.statements.filter((s) => s.kind === 'geometry-property');
  const base = declarationSchemas.geometry[keyword]!;
  const schema =
    keyword === 'expression_slot'
      ? namedFields(
          base,
          props.filter((p) => isSlotVariant(p.name)),
        )
      : base;
  readFields(
    reader,
    schema,
    props,
    start.span,
    'invalid-geometry-property',
    'duplicate-geometry-property',
  );
  return freeze({
    kind: 'geometry-block',
    keyword,
    id,
    statements: body.statements,
    span: join(start.span, body.close.span),
  });
};
export const parseGeometryPayload = (reader: AssetReader, start: Token): AssetGeometryPayload => {
  const body = statements(reader);
  return freeze({
    kind: 'geometry',
    statements: body.statements,
    span: join(start.span, body.close.span),
  });
};
