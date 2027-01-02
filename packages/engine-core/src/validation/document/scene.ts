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
  expectNumericTuple(record.inflate, 3, `${path}.inflate`, context);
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

const validateBoxMeshTail = (r: ContractRecord, p: string, ctx: ContractContext): void => {
  expectNumericTuple(r.inflate, 3, `${p}.inflate`, ctx);
  expectBoolean(r.mirror, `${p}.mirror`, ctx);
  validateFaces(r.faces, `${p}.faces`, CUBE_FACE_DIRECTIONS, ctx);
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
  if (hasOwn(record, 'motionChannels'))
    expectStringArray(record.motionChannels, path + '.motionChannels', context);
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

type NodeKindValidator = (r: ContractRecord, p: string, ctx: ContractContext) => void;

const NODE_SPECS: Readonly<
  Record<string, readonly [readonly string[], readonly string[], NodeKindValidator]>
> = {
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
      'motionChannels',
      'aimWeight',
      'lookWeight',
      'leaf',
    ],
    validateBoneFields,
  ],
  locator: [
    BASE_REQUIRED,
    [...BASE_OPTIONAL, 'ignoreInheritedScale', 'patch'],
    validateLocatorFields,
  ],
  taper: [
    [...BASE_REQUIRED, 'bounds', 'topScale', 'axis', 'inflate', 'mirror', 'faces'],
    [...PART_OPTIONAL, 'reversed'],
    (r, p, ctx) => {
      validateAxisBounds(r.bounds, `${p}.bounds`, ctx);
      expectNumericTuple(r.topScale, 2, `${p}.topScale`, ctx);
      expectLiteral(r.axis, ['x', 'y', 'z'], `${p}.axis`, ctx);
      if (hasOwn(r, 'reversed') && r.reversed !== true)
        reject(ctx, `${p}.reversed`, `${p}.reversed must be true when present.`);
      validateBoxMeshTail(r, p, ctx);
    },
  ],
  wedge: [
    [...BASE_REQUIRED, 'bounds', 'slope', 'inflate', 'mirror', 'faces'],
    PART_OPTIONAL,
    (r, p, ctx) => {
      validateAxisBounds(r.bounds, `${p}.bounds`, ctx);
      expectLiteral(r.slope, ['north', 'south', 'east', 'west'], `${p}.slope`, ctx);
      validateBoxMeshTail(r, p, ctx);
    },
  ],
  cylinder: [
    [...BASE_REQUIRED, 'origin', 'radius', 'radiusTop', 'height', 'sides', 'axis', 'faces'],
    PART_OPTIONAL,
    (r, p, ctx) => {
      expectNumericTuple(r.origin, 3, `${p}.origin`, ctx);
      for (const k of ['radius', 'radiusTop', 'height'] as const)
        expectFiniteNumber(r[k], `${p}.${k}`, ctx);
      expectLiteral(r.sides, [6, 8, 12], `${p}.sides`, ctx);
      expectLiteral(r.axis, ['x', 'y', 'z'], `${p}.axis`, ctx);
      validateFaces(r.faces, `${p}.faces`, CUBE_FACE_DIRECTIONS, ctx);
    },
  ],
  plane: [
    [...BASE_REQUIRED, 'size', 'sidedness', 'coverageId', 'faces'],
    [...PART_OPTIONAL, 'basis', 'leafCluster'],
    (r, p, ctx) => {
      if (hasOwn(r, 'leafCluster')) expectBoolean(r.leafCluster, `${p}.leafCluster`, ctx);
      const bp = `${p}.basis`;
      const basis = closedRecord(r.basis, bp, ['normal', 'uAxis', 'vAxis', 'orientation'], [], ctx);
      if (basis) {
        for (const k of ['normal', 'uAxis', 'vAxis'] as const)
          expectNumericTuple(basis[k], 3, `${bp}.${k}`, ctx);
        expectLiteral(
          basis.orientation,
          ['normal', 'mirror-u', 'mirror-v', 'rotate-90'],
          `${bp}.orientation`,
          ctx,
        );
      }
      expectNumericTuple(r.size, 2, `${p}.size`, ctx);
      expectLiteral(r.sidedness, ['front', 'double'], `${p}.sidedness`, ctx);
      expectString(r.coverageId, `${p}.coverageId`, ctx);
      validateFaces(r.faces, `${p}.faces`, PLANE_FACE_DIRECTIONS, ctx);
    },
  ],
};

const CUBE_MODES: Readonly<Record<string, string>> = {
  'axis-box': 'bounds',
  'oriented-box': 'orientedBox',
};

const resolveNodeSpec = (
  value: ContractRecord,
  path: string,
  context: ContractContext,
): readonly [readonly string[], readonly string[], NodeKindValidator?, string?] | null => {
  const kind = String(value.kind);
  if (kind === 'cube') {
    const bodyKey =
      typeof value.geometryMode === 'string' && hasOwn(CUBE_MODES, value.geometryMode)
        ? CUBE_MODES[value.geometryMode]
        : undefined;
    if (!bodyKey) {
      reject(
        context,
        `${path}.geometryMode`,
        'Cube geometryMode must be axis-box or oriented-box.',
        'scene.invalid_kind',
      );
      return null;
    }
    return [
      [...BASE_REQUIRED, 'geometryMode', bodyKey, ...CUBE_SHAPE_KEYS],
      CUBE_OPTIONAL,
      validateCubeNode,
    ];
  }
  if (hasOwn(NODE_SPECS, kind)) return NODE_SPECS[kind]!;
  return [BASE_REQUIRED, BASE_OPTIONAL, undefined, kind];
};

const validateSceneNode = (value: unknown, path: string, context: ContractContext): void => {
  if (!isClosedContractRecord(value)) {
    reject(context, path, `${path} must be a scene node object.`);
    return;
  }
  const spec = resolveNodeSpec(value, path, context);
  if (!spec) return;
  const [req, opt, validate, unsupportedKind] = spec;
  const record = closedRecord(value, path, req, opt, context);
  if (unsupportedKind !== undefined) {
    reject(
      context,
      `${path}.kind`,
      `Unsupported scene node kind "${unsupportedKind}".`,
      'scene.invalid_kind',
    );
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
  validate?.(record, path, context);
};

export const validateScene = (value: unknown, context: ContractContext): void => {
  const record = closedRecord(value, 'scene', ['roots', 'nodes'], [], context);
  if (!record) return;
  expectStringArray(record.roots, 'scene.roots', context);
  validateRecordMap(record.nodes, 'scene.nodes', context, (entry, path) => {
    validateSceneNode(entry, path, context);
  });
};
