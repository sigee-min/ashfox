import assert from 'node:assert/strict';
import { StructureInputError, parseStructureSource } from '../../src/index';

const FILE = 'roof.ashfox';

const roofSource = (roofFields: string, chimneyFields: string): string => `ashfox 1
structure house {
  size = (8b, 8b, 8b);
  roof {
    from = (0b, 3b, 0b);
    to = (7b, 7b, 7b);
    style = gable;
    stair = stair;
    ridge = ridge;
    ${roofFields}
    chimney {
      block = brick;
      ${chimneyFields}
    }
  }
}
`;

const parseRoof = (roofFields: string, chimneyFields: string) => {
  const [roof] = parseStructureSource(roofSource(roofFields, chimneyFields), FILE).ops;
  assert.ok(roof?.op === 'roof');
  return roof;
};

for (const enabled of [true, false]) {
  const roof = parseRoof(`under_eave = ${enabled}; battlement = ${enabled};`, `cap = ${enabled};`);
  assert.equal(roof.underEave, enabled);
  assert.equal(roof.battlement, enabled);
  assert.equal(roof.chimneys?.[0]?.cap, enabled);
}

const defaultRoof = parseRoof('', '');
assert.equal(Object.hasOwn(defaultRoof, 'underEave'), false);
assert.equal(Object.hasOwn(defaultRoof, 'battlement'), false);
assert.equal(defaultRoof.chimneys?.[0]?.cap, true);

for (const field of ['under_eave', 'battlement', 'cap']) {
  for (const value of ['"false"', '0', '1']) {
    const assignment = `${field} = ${value};`;
    const source = field === 'cap' ? roofSource('', assignment) : roofSource(assignment, '');
    assert.throws(
      () => parseStructureSource(source, FILE),
      (error: unknown) => {
        assert.ok(error instanceof StructureInputError);
        assert.equal(error.detail.code, 'structure.syntax');
        assert.equal(error.detail.file, FILE);
        assert.equal(error.detail.expected, `${field} = true|false`);
        assert.equal(error.detail.span?.start.offset, source.indexOf(assignment));
        return true;
      },
      assignment,
    );
  }
}
