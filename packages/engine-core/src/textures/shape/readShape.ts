import { declarationSchemas } from '../../project/program/syntax/schemas';
import type { PatchCells, Point, ShapeSpec } from './contract';
import { keySourceSpan } from '../../project/source/spans';
import { SpriteInputError } from '../../project/sprite/contract';
import {
  failSprite,
  spriteEnum,
  readInt,
  readList,
  readNum,
  spriteObject,
  spriteBlock,
} from '../../project/sprite/readHelp';

const SHAPE_KINDS_ALLOWED = [
  'rect',
  'ellipse',
  'capsule',
  'polygon',
  'line',
  'blade',
  'arc',
  'ring',
  'star',
  'bezier',
  'patch',
] as const;

const readPatchCells = (
  file: string,
  record: Record<string, unknown>,
  pointer: string,
): PatchCells => {
  const rows = readList(file, record.rows, pointer, 256);
  if (!rows.length) failSprite(file, pointer, 'nonempty rows', rows);
  const width = typeof rows[0] === 'string' ? rows[0].length : 0;
  return rows.map((row, i) => {
    if (typeof row !== 'string' || !/^[.0-9]{1,256}$/u.test(row) || row.length !== width) {
      throw new SpriteInputError({
        code: 'sprite.contract',
        file,
        ...keySourceSpan(record, 'rows/' + i),
        pointer: pointer + '/' + i,
        expected: (i === 0 ? '1–256' : width) + ' cells (0–9 or .)',
        actual: String(row).slice(0, 160),
      });
    }
    return Array.from(row, (cell) => (cell === '.' ? null : Number(cell)));
  });
};

const readPatch = (
  file: string,
  record: Record<string, unknown>,
  pointer: string,
  [x, y]: Point,
): ShapeSpec => {
  if (!Number.isInteger(x) || !Number.isInteger(y)) {
    failSprite(file, pointer + '/at', 'integer coordinates', record.at);
  }
  const cells = readPatchCells(file, record, pointer + '/rows');
  const index = record.index;
  return {
    kind: 'patch',
    x,
    y,
    cells,
    ...(index === undefined ? {} : { index: readInt(file, index, pointer + '/index', 0, 9) }),
  };
};

/** Validates and normalizes a shape record. */
export const readShape = (
  file: string,
  raw: unknown,
  w: number,
  h: number,
  pointer: string,
): ShapeSpec => {
  const r = spriteObject(file, raw, pointer);
  const kind = spriteEnum(file, r.kind, `${pointer}/kind`, SHAPE_KINDS_ALLOWED);
  const maxDim = Math.max(w, h);
  const num = (key: string, min: number, max: number) =>
    readNum(file, r[key], `${pointer}/${key}`, min, max);
  const optNum = (key: string, min: number, max: number) =>
    r[key] === undefined ? undefined : num(key, min, max);
  const pt = (val: unknown, p: string, maxX: number, maxY = maxX): Point => {
    const list = readList(file, val, p, 2);
    if (list.length !== 2) failSprite(file, p, '[x, y]', val);
    return [
      readNum(file, list[0], `${p}/0`, -maxDim, maxX),
      readNum(file, list[1], `${p}/1`, -maxDim, maxY),
    ];
  };
  const pt2 = <X extends string, Y extends string>(
    key: string,
    x: X,
    y: Y,
    maxX = maxDim * 2,
    maxY = maxX,
  ) => {
    const [a, b] = pt(r[key], `${pointer}/${key}`, maxX, maxY);
    return { [x]: a, [y]: b } as Record<X | Y, number>;
  };
  spriteBlock(file, r, pointer, declarationSchemas.sprite[kind]);
  switch (kind) {
    case 'rect': {
      const radius = optNum('radius', 0, maxDim);
      const chamfer = optNum('chamfer', 0, maxDim);
      const rotation = optNum('rotate', -360, 360);
      const at = pt(r.at, `${pointer}/at`, w, h);
      const list = readList(file, r.size, `${pointer}/size`, 2);
      if (list.length !== 2) failSprite(file, `${pointer}/size`, '[x, y]', r.size);
      return {
        kind,
        x: at[0],
        y: at[1],
        width: readNum(file, list[0], `${pointer}/size/0`, 0.25, w * 2),
        height: readNum(file, list[1], `${pointer}/size/1`, 0.25, h * 2),
        ...(radius !== undefined ? { radius } : {}),
        ...(chamfer !== undefined ? { chamfer } : {}),
        ...(rotation !== undefined ? { rotation } : {}),
      };
    }
    case 'ellipse': {
      const rotation = optNum('rotate', -360, 360);
      return {
        kind,
        ...pt2('at', 'cx', 'cy'),
        rx: num('rx', 0.25, maxDim * 2),
        ry: num('ry', 0.25, maxDim * 2),
        ...(rotation !== undefined ? { rotation } : {}),
      };
    }
    case 'capsule': {
      const r2 = optNum('r2', 0.1, maxDim);
      return {
        kind,
        ...pt2('from', 'x1', 'y1'),
        ...pt2('to', 'x2', 'y2'),
        radius: num('radius', 0.2, maxDim),
        ...(r2 !== undefined ? { r2 } : {}),
      };
    }
    case 'line':
      return {
        kind,
        ...pt2('from', 'x1', 'y1'),
        ...pt2('to', 'x2', 'y2'),
        thickness: num('thickness', 0.25, maxDim),
      };
    case 'polygon': {
      const pts = readList(file, r.points, `${pointer}/points`, 32);
      if (pts.length < 3) failSprite(file, `${pointer}/points`, '>= 3 points', pts.length);
      const radius = optNum('radius', 0, maxDim);
      return {
        kind,
        points: pts.map((p, i) => pt(p, `${pointer}/points/${i}`, maxDim * 2)),
        ...(radius !== undefined ? { radius } : {}),
      };
    }
    case 'blade':
      return {
        kind,
        ...pt2('from', 'x1', 'y1'),
        ...pt2('to', 'x2', 'y2'),
        base_width: num('base_width', 0.5, maxDim),
        tip_width: optNum('tip_width', 0, maxDim) ?? 0.5,
        belly: optNum('belly', -maxDim, maxDim) ?? 0,
        curve: optNum('curve', -maxDim, maxDim) ?? 0,
      };
    case 'arc':
      return {
        kind,
        ...pt2('at', 'cx', 'cy'),
        radius: num('radius', 0.5, maxDim * 2),
        thickness: num('thickness', 0.25, maxDim),
        start_deg: num('start_deg', -720, 720),
        end_deg: num('end_deg', -720, 720),
        cap:
          r.cap === undefined
            ? 'round'
            : spriteEnum(file, r.cap, `${pointer}/cap`, ['round', 'flat']),
      };
    case 'ring':
      return {
        kind,
        ...pt2('at', 'cx', 'cy'),
        radius: num('radius', 0.5, maxDim * 2),
        thickness: num('thickness', 0.25, maxDim),
      };
    case 'star': {
      const outer = num('outer_r', 1, maxDim * 2);
      return {
        kind,
        ...pt2('at', 'cx', 'cy'),
        outer_r: outer,
        inner_r: num('inner_r', 0.25, outer),
        points: readInt(file, r.points, `${pointer}/points`, 3, 24),
        rotation: optNum('rotate', -360, 360) ?? 0,
        roundness: optNum('roundness', 0, maxDim) ?? 0,
      };
    }
    case 'bezier': {
      const pts = readList(file, r.points, `${pointer}/points`, 4);
      if (pts.length < 3 || pts.length > 4) {
        failSprite(file, `${pointer}/points`, '3 or 4 control points', pts.length);
      }
      const endThick = optNum('end_thickness', 0.1, maxDim);
      return {
        kind,
        points: pts.map((p, i) => pt(p, `${pointer}/points/${i}`, maxDim * 2)),
        thickness: num('thickness', 0.25, maxDim),
        ...(endThick !== undefined ? { end_thickness: endThick } : {}),
      };
    }
    case 'patch':
      return readPatch(file, r, pointer, pt(r.at, pointer + '/at', w, h));
  }
};
