import { LEAF_MOTIONS } from '../../../../library/sdk/spec/gameNested';
import { JOINT_ROLES, LIMBS, SIDES, LOCOMOTION, LIMB_PAIRS } from '../../model/joint';
import { isClosedContractRecord } from '@ashfox/internal-contracts';
import { CUBE_FACE_DIRECTIONS, PLANE_FACE_DIRECTIONS } from '../../model';
import {
  closedRecord,
  expectArray,
  expectBoolean,
  expectFiniteNumber,
  expectLiteral,
  expectNullableString,
  expectNumericTuple,
  expectString,
  expectStringArray,
  hasOwn,
  reject,
  validateRecordMap,
  type ContractContext,
  type ContractRecord,
} from './shared';

const BASE_REQUIRED = ['id', 'kind', 'name', 'parentId', 'transform', 'visible'];
const BASE_OPTIONAL = ['tags'];
const PART_OPTIONAL = [...BASE_OPTIONAL, 'collision'];
const CUBE_OPTIONAL = [...PART_OPTIONAL, 'uvOffset', 'rescale', 'shade', 'lightEmission'];
const CUBE_SHAPE_KEYS = ['inflate', 'mirror', 'boxUv', 'faces'];
const ORIENTED_BOX_KEYS = [
  'unrotatedFrom',
  'unrotatedTo',
  'pivot',
  'rotation',
  'cornerDenominator',
  'cornerNumerators',
  'cornerDigest',
  'faceChartDigest',
  'coverProofDigest',
];

const validateFaces = (
  value: unknown,
  path: string,
  directions: readonly string[],
  context: ContractContext,
): void => {
  const record = closedRecord(value, path, directions, [], context);
  if (!record) return;
  for (const direction of directions) {
    const facePath = `${path}.${direction}`;
    const face = closedRecord(
      record[direction],
      facePath,
      ['enabled', 'textureId'],
      ['uv', 'rotation', 'cullFace', 'tintIndex', 'materialInstance'],
      context,
    );
    if (!face) continue;
    expectBoolean(face.enabled, `${facePath}.enabled`, context);
    expectNullableString(face.textureId, `${facePath}.textureId`, context);
    if (hasOwn(face, 'uv')) expectNumericTuple(face.uv, 4, `${facePath}.uv`, context);
    if (hasOwn(face, 'rotation'))
      expectLiteral(face.rotation, [0, 90, 180, 270], `${facePath}.rotation`, context);
    if (hasOwn(face, 'cullFace'))
      expectLiteral(face.cullFace, CUBE_FACE_DIRECTIONS, `${facePath}.cullFace`, context);
    if (hasOwn(face, 'tintIndex'))
      expectFiniteNumber(face.tintIndex, `${facePath}.tintIndex`, context);
    if (hasOwn(face, 'materialInstance'))
      expectString(face.materialInstance, `${facePath}.materialInstance`, context);
  }
};

const validateAxisBounds = (value: unknown, path: string, context: ContractContext): void => {
  const bounds = closedRecord(value, path, ['from', 'to'], [], context);
  if (!bounds) return;
  expectNumericTuple(bounds.from, 3, `${path}.from`, context);
  expectNumericTuple(bounds.to, 3, `${path}.to`, context);
};

const validateCubeNode = (record: ContractRecord, path: string, context: ContractContext): void => {
  expectString(record.geometryMode, `${path}.geometryMode`, context);
  if (record.geometryMode === 'axis-box') {
    validateAxisBounds(record.bounds, `${path}.bounds`, context);
  } else if (record.geometryMode === 'oriented-box') {
    const orientedPath = `${path}.orientedBox`;
    const oriented = closedRecord(record.orientedBox, orientedPath, ORIENTED_BOX_KEYS, [], context);
    if (oriented) {
      expectNumericTuple(oriented.unrotatedFrom, 3, `${orientedPath}.unrotatedFrom`, context);
      expectNumericTuple(oriented.unrotatedTo, 3, `${orientedPath}.unrotatedTo`, context);
      expectNumericTuple(oriented.pivot, 3, `${orientedPath}.pivot`, context);
      const rot = closedRecord(
        oriented.rotation,
        `${orientedPath}.rotation`,
        ['axis', 'angle22_5Units'],
        [],
        context,
      );
      if (rot) {
        expectLiteral(rot.axis, ['x', 'y', 'z'], `${orientedPath}.rotation.axis`, context);
        expectLiteral(
          rot.angle22_5Units,
          [-2, -1, 1, 2],
          `${orientedPath}.rotation.angle22_5Units`,
          context,
        );
      }
      expectFiniteNumber(oriented.cornerDenominator, `${orientedPath}.cornerDenominator`, context);
      const corners = oriented.cornerNumerators;
      if (!(
        Array.isArray(corners) &&
        corners.length === 8 &&
        corners.every(
          (c) => Array.isArray(c) && c.length === 3 && c.every((e) => typeof e === 'string'),
        )
      )) {
        reject(
          context,
          `${orientedPath}.cornerNumerators`,
          'Oriented box must carry eight exact string corner tuples.',
        );
      }
      for (const key of ['cornerDigest', 'faceChartDigest', 'coverProofDigest'] as const) {
        expectString(oriented[key], `${orientedPath}.${key}`, context);
      }
    }
  }
  expectFiniteNumber(record.inflate, `${path}.inflate`, context);
  expectBoolean(record.mirror, `${path}.mirror`, context);
  expectBoolean(record.boxUv, `${path}.boxUv`, context);
  validateFaces(record.faces, `${path}.faces`, CUBE_FACE_DIRECTIONS, context);
  if (hasOwn(record, 'uvOffset'))
    expectNumericTuple(record.uvOffset, 2, `${path}.uvOffset`, context);
  if (hasOwn(record, 'rescale')) expectBoolean(record.rescale, `${path}.rescale`, context);
  if (hasOwn(record, 'shade')) expectBoolean(record.shade, `${path}.shade`, context);
  if (hasOwn(record, 'lightEmission'))
    expectFiniteNumber(record.lightEmission, `${path}.lightEmission`, context);
};

const NODE_SPECS: Readonly<Record<string, readonly [readonly string[], readonly string[]]>> = {
  bone: [
    BASE_REQUIRED,
    [
      ...BASE_OPTIONAL,
      'canonicalFrame',
      'role',
      'masks',
      'limb',
      'side',
      'pair',
      'locomotion',
      'attachment',
      'limits',
      'aimWeight',
      'lookWeight',
      'leaf',
    ],
  ],
  locator: [BASE_REQUIRED, [...BASE_OPTIONAL, 'ignoreInheritedScale', 'patch']],
  taper: [
    [...BASE_REQUIRED, 'bounds', 'topScale', 'axis', 'inflate', 'mirror', 'faces'],
    [...PART_OPTIONAL, 'reversed'],
  ],
  wedge: [[...BASE_REQUIRED, 'bounds', 'slope', 'inflate', 'mirror', 'faces'], PART_OPTIONAL],
  cylinder: [
    [...BASE_REQUIRED, 'origin', 'radius', 'radiusTop', 'height', 'sides', 'axis', 'faces'],
    PART_OPTIONAL,
  ],
  plane: [
    [...BASE_REQUIRED, 'size', 'sidedness', 'coverageId', 'faces'],
    [...PART_OPTIONAL, 'basis'],
  ],
};

const validateBoneFields = (
  record: ContractRecord,
  path: string,
  context: ContractContext,
): void => {
  for (const [key, values] of Object.entries({
    role: JOINT_ROLES,
    leaf: LEAF_MOTIONS,
    limb: LIMBS,
    side: SIDES,
    pair: LIMB_PAIRS,
    locomotion: LOCOMOTION,
  })) {
    if (hasOwn(record, key)) expectLiteral(record[key], values, `${path}.${key}`, context);
  }
  if (hasOwn(record, 'masks'))
    expectArray(record.masks, path + '.masks', context)?.forEach((value, i) => {
      const p = path + '.masks[' + i + ']';
      const m = closedRecord(value, p, ['id', 'priority', 'mode', 'weight', 'joints'], [], context);
      if (!m) return;
      expectString(m.id, p + '.id', context);
      expectFiniteNumber(m.priority, p + '.priority', context);
      expectFiniteNumber(m.weight, p + '.weight', context);
      expectLiteral(m.mode, ['override', 'additive'], p + '.mode', context);
      expectStringArray(m.joints, p + '.joints', context);
    });
  if (hasOwn(record, 'aimWeight'))
    expectFiniteNumber(record.aimWeight, `${path}.aimWeight`, context);
  if (hasOwn(record, 'lookWeight'))
    expectFiniteNumber(record.lookWeight, `${path}.lookWeight`, context);
  if (hasOwn(record, 'limits')) {
    const limits = closedRecord(
      record.limits,
      `${path}.limits`,
      [],
      ['pitch', 'yaw', 'roll'],
      context,
    );
    for (const [axis, range] of Object.entries(limits ?? {}))
      expectNumericTuple(range, 2, `${path}.limits.${axis}`, context);
  }
  if (hasOwn(record, 'attachment')) expectString(record.attachment, `${path}.attachment`, context);
  if (!hasOwn(record, 'canonicalFrame')) return;
  const fp = `${path}.canonicalFrame`;
  const frame = closedRecord(
    record.canonicalFrame,
    fp,
    ['origin', 'xAxis', 'yAxis', 'zAxis', 'determinant', 'rotation'],
    [],
    context,
  );
  if (!frame) return;
  for (const k of ['origin', 'xAxis', 'yAxis', 'zAxis', 'rotation'] as const) {
    expectNumericTuple(frame[k], 3, `${fp}.${k}`, context);
  }
  if (frame.determinant !== 1 && frame.determinant !== -1) {
    reject(context, `${fp}.determinant`, `${fp}.determinant must be 1 or -1.`);
  }
};

const validateLocatorFields = (record: ContractRecord, path: string, context: ContractContext) => {
  if (hasOwn(record, 'patch')) {
    const base = `${path}.patch`;
    const patch = closedRecord(
      record.patch,
      base,
      ['slot', 'key', 'second', 'texture', 'rect', 'offset'],
      [],
      context,
    );
    if (patch) {
      for (const k of ['slot', 'key', 'texture']) expectString(patch[k], base + '.' + k, context);
      expectBoolean(patch.second, base + '.second', context);
      expectNumericTuple(patch.rect, 4, base + '.rect', context);
      expectNumericTuple(patch.offset, 2, base + '.offset', context);
    }
  }
  if (hasOwn(record, 'ignoreInheritedScale'))
    expectBoolean(record.ignoreInheritedScale, `${path}.ignoreInheritedScale`, context);
};

function validateCollisionBounds(record: ContractRecord, path: string, context: ContractContext) {
  if (hasOwn(record, 'collision'))
    expectArray(record.collision, path + '.collision', context)?.forEach((box, i) =>
      validateAxisBounds(box, path + '.collision[' + i + ']', context),
    );
}

const validateSceneNode = (value: unknown, path: string, context: ContractContext): void => {
  if (!isClosedContractRecord(value)) {
    reject(context, path, `${path} must be a scene node object.`);
    return;
  }
  const kind = String(value.kind);
  let record: ContractRecord | null;
  if (kind === 'cube') {
    if (value.geometryMode === 'axis-box') {
      record = closedRecord(
        value,
        path,
        [...BASE_REQUIRED, 'geometryMode', 'bounds', ...CUBE_SHAPE_KEYS],
        CUBE_OPTIONAL,
        context,
      );
    } else if (value.geometryMode === 'oriented-box') {
      record = closedRecord(
        value,
        path,
        [...BASE_REQUIRED, 'geometryMode', 'orientedBox', ...CUBE_SHAPE_KEYS],
        CUBE_OPTIONAL,
        context,
      );
    } else {
      reject(
        context,
        `${path}.geometryMode`,
        'Cube geometryMode must be axis-box or oriented-box.',
        'scene.invalid_kind',
      );
      return;
    }
  } else if (hasOwn(NODE_SPECS, kind)) {
    const [req, opt] = NODE_SPECS[kind]!;
    record = closedRecord(value, path, req, opt, context);
  } else {
    record = closedRecord(value, path, BASE_REQUIRED, BASE_OPTIONAL, context);
    reject(context, `${path}.kind`, `Unsupported scene node kind "${kind}".`, 'scene.invalid_kind');
  }
  if (!record) return;
  validateCollisionBounds(record, path, context);
  expectString(record.id, `${path}.id`, context);
  expectString(record.name, `${path}.name`, context);
  expectNullableString(record.parentId, `${path}.parentId`, context);
  expectBoolean(record.visible, `${path}.visible`, context);
  const tr = closedRecord(
    record.transform,
    `${path}.transform`,
    ['position', 'rotation', 'scale', 'pivot'],
    [],
    context,
  );
  if (tr) {
    for (const k of ['position', 'rotation', 'scale', 'pivot'] as const) {
      expectNumericTuple(tr[k], 3, `${path}.transform.${k}`, context);
    }
  }
  if (hasOwn(record, 'tags')) expectStringArray(record.tags, `${path}.tags`, context);
  if (kind === 'bone') {
    validateBoneFields(record, path, context);
  } else if (kind === 'locator') {
    validateLocatorFields(record, path, context);
  } else if (kind === 'cube') {
    validateCubeNode(record, path, context);
  } else if (kind === 'taper') {
    validateAxisBounds(record.bounds, `${path}.bounds`, context);
    expectNumericTuple(record.topScale, 2, `${path}.topScale`, context);
    expectLiteral(record.axis, ['x', 'y', 'z'], `${path}.axis`, context);
    if (hasOwn(record, 'reversed') && record.reversed !== true) {
      reject(context, `${path}.reversed`, `${path}.reversed must be true when present.`);
    }
    expectFiniteNumber(record.inflate, `${path}.inflate`, context);
    expectBoolean(record.mirror, `${path}.mirror`, context);
    validateFaces(record.faces, `${path}.faces`, CUBE_FACE_DIRECTIONS, context);
  } else if (kind === 'wedge') {
    validateAxisBounds(record.bounds, `${path}.bounds`, context);
    expectLiteral(record.slope, ['north', 'south', 'east', 'west'], `${path}.slope`, context);
    expectFiniteNumber(record.inflate, `${path}.inflate`, context);
    expectBoolean(record.mirror, `${path}.mirror`, context);
    validateFaces(record.faces, `${path}.faces`, CUBE_FACE_DIRECTIONS, context);
  } else if (kind === 'cylinder') {
    expectNumericTuple(record.origin, 3, `${path}.origin`, context);
    expectFiniteNumber(record.radius, `${path}.radius`, context);
    expectFiniteNumber(record.radiusTop, `${path}.radiusTop`, context);
    expectFiniteNumber(record.height, `${path}.height`, context);
    expectLiteral(record.sides, [6, 8, 12], `${path}.sides`, context);
    expectLiteral(record.axis, ['x', 'y', 'z'], `${path}.axis`, context);
    validateFaces(record.faces, `${path}.faces`, CUBE_FACE_DIRECTIONS, context);
  } else if (kind === 'plane') {
    const bp = `${path}.basis`;
    const basis = closedRecord(
      record.basis,
      bp,
      ['normal', 'uAxis', 'vAxis', 'orientation'],
      [],
      context,
    );
    if (basis) {
      for (const k of ['normal', 'uAxis', 'vAxis'] as const)
        expectNumericTuple(basis[k], 3, `${bp}.${k}`, context);
      expectLiteral(
        basis.orientation,
        ['normal', 'mirror-u', 'mirror-v', 'rotate-90'],
        `${bp}.orientation`,
        context,
      );
    }
    expectNumericTuple(record.size, 2, `${path}.size`, context);
    expectLiteral(record.sidedness, ['front', 'double'], `${path}.sidedness`, context);
    expectString(record.coverageId, `${path}.coverageId`, context);
    validateFaces(record.faces, `${path}.faces`, PLANE_FACE_DIRECTIONS, context);
  }
};

export const validateScene = (value: unknown, context: ContractContext): void => {
  const record = closedRecord(value, 'scene', ['roots', 'nodes'], [], context);
  if (!record) return;
  expectStringArray(record.roots, 'scene.roots', context);
  validateRecordMap(record.nodes, 'scene.nodes', context, (entry, path) => {
    validateSceneNode(entry, path, context);
  });
};
