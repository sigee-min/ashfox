import { BADGE_VARIANTS, type BadgeVariant, type Point, type ShapeSpec } from './contract';
import {
  failSprite,
  readChoice,
  readInt,
  readList,
  readNum,
  readRecord,
  type RecordValue,
} from './readHelp';

const readCoordPoint = (
  file: string,
  value: unknown,
  pointer: string,
  min: number,
  maxX: number,
  maxY = maxX,
): Point => {
  const list = readList(file, value, pointer, 2);
  if (list.length !== 2) failSprite(file, pointer, '[x, y]', value);
  return [
    readNum(file, list[0], `${pointer}/0`, min, maxX),
    readNum(file, list[1], `${pointer}/1`, min, maxY),
  ];
};

const readRectShape = (
  file: string,
  r: RecordValue,
  w: number,
  h: number,
  pointer: string,
): ShapeSpec => {
  readRecord(
    file,
    r,
    pointer,
    ['kind', 'x', 'y', 'width', 'height'],
    ['radius', 'chamfer', 'rotation'],
  );
  const maxDim = Math.max(w, h);
  const radius =
    r.radius === undefined ? undefined : readNum(file, r.radius, `${pointer}/radius`, 0, maxDim);
  const chamfer =
    r.chamfer === undefined ? undefined : readNum(file, r.chamfer, `${pointer}/chamfer`, 0, maxDim);
  const rotation =
    r.rotation === undefined
      ? undefined
      : readNum(file, r.rotation, `${pointer}/rotation`, -360, 360);
  return {
    kind: 'rect',
    x: readNum(file, r.x, `${pointer}/x`, -maxDim, w),
    y: readNum(file, r.y, `${pointer}/y`, -maxDim, h),
    width: readNum(file, r.width, `${pointer}/width`, 0.25, w * 2),
    height: readNum(file, r.height, `${pointer}/height`, 0.25, h * 2),
    ...(radius !== undefined ? { radius } : {}),
    ...(chamfer !== undefined ? { chamfer } : {}),
    ...(rotation !== undefined ? { rotation } : {}),
  };
};

const readEllipseOrCapsule = (
  file: string,
  r: RecordValue,
  kind: 'ellipse' | 'capsule',
  w: number,
  h: number,
  pointer: string,
): ShapeSpec => {
  const maxDim = Math.max(w, h);
  if (kind === 'ellipse') {
    readRecord(file, r, pointer, ['kind', 'cx', 'cy', 'rx', 'ry'], ['rotation']);
    const rotation =
      r.rotation === undefined
        ? undefined
        : readNum(file, r.rotation, `${pointer}/rotation`, -360, 360);
    return {
      kind,
      cx: readNum(file, r.cx, `${pointer}/cx`, -maxDim, maxDim * 2),
      cy: readNum(file, r.cy, `${pointer}/cy`, -maxDim, maxDim * 2),
      rx: readNum(file, r.rx, `${pointer}/rx`, 0.25, maxDim * 2),
      ry: readNum(file, r.ry, `${pointer}/ry`, 0.25, maxDim * 2),
      ...(rotation !== undefined ? { rotation } : {}),
    };
  }
  readRecord(file, r, pointer, ['kind', 'x1', 'y1', 'x2', 'y2', 'radius'], ['r2']);
  const r2 = r.r2 === undefined ? undefined : readNum(file, r.r2, `${pointer}/r2`, 0.1, maxDim);
  return {
    kind,
    x1: readNum(file, r.x1, `${pointer}/x1`, -maxDim, maxDim * 2),
    y1: readNum(file, r.y1, `${pointer}/y1`, -maxDim, maxDim * 2),
    x2: readNum(file, r.x2, `${pointer}/x2`, -maxDim, maxDim * 2),
    y2: readNum(file, r.y2, `${pointer}/y2`, -maxDim, maxDim * 2),
    radius: readNum(file, r.radius, `${pointer}/radius`, 0.2, maxDim),
    ...(r2 !== undefined ? { r2 } : {}),
  };
};

const readPolygonOrLine = (
  file: string,
  r: RecordValue,
  kind: 'polygon' | 'line',
  w: number,
  h: number,
  pointer: string,
): ShapeSpec => {
  const maxDim = Math.max(w, h);
  if (kind === 'line') {
    readRecord(file, r, pointer, ['kind', 'x1', 'y1', 'x2', 'y2', 'thickness']);
    return {
      kind,
      x1: readNum(file, r.x1, `${pointer}/x1`, -maxDim, maxDim * 2),
      y1: readNum(file, r.y1, `${pointer}/y1`, -maxDim, maxDim * 2),
      x2: readNum(file, r.x2, `${pointer}/x2`, -maxDim, maxDim * 2),
      y2: readNum(file, r.y2, `${pointer}/y2`, -maxDim, maxDim * 2),
      thickness: readNum(file, r.thickness, `${pointer}/thickness`, 0.25, maxDim),
    };
  }
  readRecord(file, r, pointer, ['kind', 'points'], ['radius']);
  const pts = readList(file, r.points, `${pointer}/points`, 32);
  if (pts.length < 3) failSprite(file, `${pointer}/points`, '>= 3 points', pts.length);
  const radius =
    r.radius === undefined ? undefined : readNum(file, r.radius, `${pointer}/radius`, 0, maxDim);
  return {
    kind,
    points: pts.map((pt, i) =>
      readCoordPoint(file, pt, `${pointer}/points/${i}`, -maxDim, maxDim * 2),
    ),
    ...(radius !== undefined ? { radius } : {}),
  };
};

const readBladeOrArc = (
  file: string,
  r: RecordValue,
  kind: 'blade' | 'arc',
  w: number,
  h: number,
  pointer: string,
): ShapeSpec => {
  const maxDim = Math.max(w, h);
  if (kind === 'blade') {
    readRecord(
      file,
      r,
      pointer,
      ['kind', 'x1', 'y1', 'x2', 'y2', 'base_width'],
      ['tip_width', 'belly', 'curve'],
    );
    return {
      kind,
      x1: readNum(file, r.x1, `${pointer}/x1`, -maxDim, maxDim * 2),
      y1: readNum(file, r.y1, `${pointer}/y1`, -maxDim, maxDim * 2),
      x2: readNum(file, r.x2, `${pointer}/x2`, -maxDim, maxDim * 2),
      y2: readNum(file, r.y2, `${pointer}/y2`, -maxDim, maxDim * 2),
      base_width: readNum(file, r.base_width, `${pointer}/base_width`, 0.5, maxDim),
      tip_width:
        r.tip_width === undefined
          ? 0.5
          : readNum(file, r.tip_width, `${pointer}/tip_width`, 0, maxDim),
      belly:
        r.belly === undefined ? 0 : readNum(file, r.belly, `${pointer}/belly`, -maxDim, maxDim),
      curve:
        r.curve === undefined ? 0 : readNum(file, r.curve, `${pointer}/curve`, -maxDim, maxDim),
    };
  }
  readRecord(
    file,
    r,
    pointer,
    ['kind', 'cx', 'cy', 'radius', 'thickness', 'start_deg', 'end_deg'],
    ['cap'],
  );
  return {
    kind,
    cx: readNum(file, r.cx, `${pointer}/cx`, -maxDim, maxDim * 2),
    cy: readNum(file, r.cy, `${pointer}/cy`, -maxDim, maxDim * 2),
    radius: readNum(file, r.radius, `${pointer}/radius`, 0.5, maxDim * 2),
    thickness: readNum(file, r.thickness, `${pointer}/thickness`, 0.25, maxDim),
    start_deg: readNum(file, r.start_deg, `${pointer}/start_deg`, -720, 720),
    end_deg: readNum(file, r.end_deg, `${pointer}/end_deg`, -720, 720),
    cap:
      r.cap === undefined ? 'round' : readChoice(file, r.cap, `${pointer}/cap`, ['round', 'flat']),
  };
};

const readRingOrStar = (
  file: string,
  r: RecordValue,
  kind: 'ring' | 'star',
  w: number,
  h: number,
  pointer: string,
): ShapeSpec => {
  const maxDim = Math.max(w, h);
  if (kind === 'ring') {
    readRecord(file, r, pointer, ['kind', 'cx', 'cy', 'radius', 'thickness']);
    return {
      kind,
      cx: readNum(file, r.cx, `${pointer}/cx`, -maxDim, maxDim * 2),
      cy: readNum(file, r.cy, `${pointer}/cy`, -maxDim, maxDim * 2),
      radius: readNum(file, r.radius, `${pointer}/radius`, 0.5, maxDim * 2),
      thickness: readNum(file, r.thickness, `${pointer}/thickness`, 0.25, maxDim),
    };
  }
  readRecord(
    file,
    r,
    pointer,
    ['kind', 'cx', 'cy', 'outer_r', 'inner_r', 'points'],
    ['rotation', 'roundness'],
  );
  const outer = readNum(file, r.outer_r, `${pointer}/outer_r`, 1, maxDim * 2);
  return {
    kind,
    cx: readNum(file, r.cx, `${pointer}/cx`, -maxDim, maxDim * 2),
    cy: readNum(file, r.cy, `${pointer}/cy`, -maxDim, maxDim * 2),
    outer_r: outer,
    inner_r: readNum(file, r.inner_r, `${pointer}/inner_r`, 0.25, outer),
    points: readInt(file, r.points, `${pointer}/points`, 3, 24),
    rotation:
      r.rotation === undefined ? 0 : readNum(file, r.rotation, `${pointer}/rotation`, -360, 360),
    roundness:
      r.roundness === undefined ? 0 : readNum(file, r.roundness, `${pointer}/roundness`, 0, maxDim),
  };
};

const readBezierOrBadge = (
  file: string,
  r: RecordValue,
  kind: 'bezier' | 'badge',
  w: number,
  h: number,
  pointer: string,
): ShapeSpec => {
  const maxDim = Math.max(w, h);
  if (kind === 'bezier') {
    readRecord(file, r, pointer, ['kind', 'points', 'thickness'], ['end_thickness']);
    const pts = readList(file, r.points, `${pointer}/points`, 4);
    if (pts.length < 3 || pts.length > 4) {
      failSprite(file, `${pointer}/points`, '3 or 4 control points', pts.length);
    }
    const endThick =
      r.end_thickness === undefined
        ? undefined
        : readNum(file, r.end_thickness, `${pointer}/end_thickness`, 0.1, maxDim);
    return {
      kind,
      points: pts.map((pt, i) =>
        readCoordPoint(file, pt, `${pointer}/points/${i}`, -maxDim, maxDim * 2),
      ),
      thickness: readNum(file, r.thickness, `${pointer}/thickness`, 0.25, maxDim),
      ...(endThick !== undefined ? { end_thickness: endThick } : {}),
    };
  }
  readRecord(
    file,
    r,
    pointer,
    ['kind', 'variant', 'cx', 'cy', 'rx', 'ry'],
    ['rotation', 'text', 'stroke'],
  );
  const variant = readChoice(file, r.variant, `${pointer}/variant`, BADGE_VARIANTS);
  const text = readBadgeText(file, r.text, variant, `${pointer}/text`);
  const stroke =
    r.stroke === undefined ? undefined : readNum(file, r.stroke, `${pointer}/stroke`, 0.25, maxDim);
  return {
    kind,
    variant,
    cx: readNum(file, r.cx, `${pointer}/cx`, -maxDim, maxDim * 2),
    cy: readNum(file, r.cy, `${pointer}/cy`, -maxDim, maxDim * 2),
    rx: readNum(file, r.rx, `${pointer}/rx`, 0.5, maxDim * 2),
    ry: readNum(file, r.ry, `${pointer}/ry`, 0.5, maxDim * 2),
    rotation:
      r.rotation === undefined ? 0 : readNum(file, r.rotation, `${pointer}/rotation`, -360, 360),
    ...(text !== undefined ? { text } : {}),
    ...(stroke !== undefined ? { stroke } : {}),
  };
};

const VALID_GLYPHS = new Set('0123456789N!?+X-'.split(''));

const readBadgeText = (
  file: string,
  raw: unknown,
  variant: BadgeVariant,
  pointer: string,
): string | undefined => {
  if (variant !== 'glyph') {
    if (raw !== undefined) failSprite(file, pointer, 'omit text unless variant=glyph', raw);
    return undefined;
  }
  if (typeof raw !== 'string' || raw.length !== 1 || !VALID_GLYPHS.has(raw)) {
    failSprite(file, pointer, 'single glyph character (0-9, N, !, ?, +, X, -)', raw);
  }
  return raw as string;
};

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
  'badge',
] as const;

/** Validates and normalizes an analytical SDF shape record. */
export const readShape = (
  file: string,
  raw: unknown,
  width: number,
  height: number,
  pointer: string,
): ShapeSpec => {
  const r = readRecord(file, raw, pointer);
  const kind = readChoice(file, r.kind, `${pointer}/kind`, SHAPE_KINDS_ALLOWED);
  if (kind === 'rect') return readRectShape(file, r, width, height, pointer);
  if (kind === 'ellipse' || kind === 'capsule') {
    return readEllipseOrCapsule(file, r, kind, width, height, pointer);
  }
  if (kind === 'polygon' || kind === 'line') {
    return readPolygonOrLine(file, r, kind, width, height, pointer);
  }
  if (kind === 'blade' || kind === 'arc') {
    return readBladeOrArc(file, r, kind, width, height, pointer);
  }
  if (kind === 'ring' || kind === 'star') {
    return readRingOrStar(file, r, kind, width, height, pointer);
  }
  return readBezierOrBadge(file, r, kind, width, height, pointer);
};
