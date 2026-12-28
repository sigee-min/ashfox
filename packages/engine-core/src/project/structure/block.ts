import {
  CLOCKWISE_FACING,
  mirrorCardinal,
  rotateCardinal,
  type BlockRotation,
  type CardinalFacing,
  type MirrorAxis,
} from './facings';
import { VANILLA_NAMESPACE } from '../../model/minecraftFormat';
import { formatBlockState } from './literal';

export type BlockId = string;
export interface BlockState {
  readonly block: BlockId;
  readonly mountCollision?: import('../../model/identity').CollisionBoxes;
  readonly collision?: import('../../model/identity').CollisionBoxes;
  /** Source qualification is independent of the palette key and Java export binding. */
  readonly sourceNamespace?: typeof VANILLA_NAMESPACE;
  readonly facing?: CardinalFacing;
  readonly half?: 'top' | 'bottom';
  readonly axis?: 'x' | 'y' | 'z';
  readonly open?: boolean;
  readonly connections?: number;
  readonly variant?: string;
  readonly hinge?: 'left' | 'right';
  readonly properties?: Readonly<Record<string, string>>;
}
export const AIR_STATE: BlockState = Object.freeze({ block: 'air' });

// Each three-bit lane preserves absent, disconnected and wall-height states.
const arms = ['', 'false', 'true', 'none', 'low', 'tall'] as const;
const remap = (bits: number, transform: (dir: CardinalFacing) => CardinalFacing) =>
  CLOCKWISE_FACING.reduce(
    (result, dir, i) =>
      result | (((bits >>> (i * 3)) & 7) << (3 * CLOCKWISE_FACING.indexOf(transform(dir)))),
    0,
  );

const readConnections = (rest: Record<string, string>) => {
  let bits = 0;
  for (const [i, dir] of CLOCKWISE_FACING.entries()) {
    const arm = arms.findIndex((value) => value === rest[dir]);
    if (arm <= 0) continue;
    bits |= arm << (i * 3);
    delete rest[dir];
  }
  return bits;
};

const take = <T extends string>(
  props: Record<string, string>,
  key: string,
  values: readonly T[],
) => {
  const value = values.find((item) => item === props[key]);
  if (value !== undefined) delete props[key];
  return value;
};

export const toBlockState = (
  { name: literal, properties }: import('./literal').ParsedBlockState,
  sourceNamespace?: BlockState['sourceNamespace'],
): BlockState => {
  const block = literal.replace(/^minecraft:/u, '');
  if (block !== literal) sourceNamespace = VANILLA_NAMESPACE;
  if (block === 'air' && !Object.keys(properties).length)
    return sourceNamespace ? { ...AIR_STATE, sourceNamespace } : AIR_STATE;
  const rest = { ...properties };
  const connections = readConnections(rest);
  const facing = take(rest, 'facing', CLOCKWISE_FACING);
  const half = take(rest, 'half', ['top', 'bottom']);
  const axis = take(rest, 'axis', ['x', 'y', 'z']);
  const open = take(rest, 'open', ['true', 'false']);
  const hinge = take(rest, 'hinge', ['left', 'right']);
  const variant = rest.shape;
  delete rest.shape;
  return {
    block,
    ...(sourceNamespace && { sourceNamespace }),
    ...(facing && { facing }),
    ...(half && { half }),
    ...(axis && { axis }),
    ...(open && { open: open === 'true' }),
    ...(hinge && { hinge }),
    ...(variant && { variant }),
    ...(connections && { connections }),
    ...(Object.keys(rest).length && { properties: rest }),
  };
};

export const blockProperties = (state: BlockState): Readonly<Record<string, string>> => {
  const out: Record<string, string> = { ...state.properties };
  if (state.facing) out.facing = state.facing;
  if (state.axis) out.axis = state.axis;
  if (state.half) out.half = state.half;
  if (state.open !== undefined) out.open = String(state.open);
  if (state.variant) out.shape = state.variant;
  if (state.hinge) out.hinge = state.hinge;
  if (state.connections)
    for (const [i, dir] of CLOCKWISE_FACING.entries()) {
      const arm = arms[(state.connections >>> (i * 3)) & 7];
      if (arm) out[dir] = arm;
    }
  return out;
};

export const turnState = (state: BlockState, rotation: BlockRotation): BlockState => {
  if (!rotation) return state;
  const turn = (d: CardinalFacing) => rotateCardinal(d, rotation);
  const swap = rotation !== 180;
  return {
    ...state,
    ...(state.facing && { facing: turn(state.facing) }),
    ...(swap && state.axis && state.axis !== 'y' && { axis: state.axis === 'x' ? 'z' : 'x' }),
    ...(state.connections && { connections: remap(state.connections, turn) }),
  };
};
export const reflectState = (state: BlockState, axis: MirrorAxis): BlockState => {
  const flip = (d: CardinalFacing) => mirrorCardinal(d, axis);
  return {
    ...state,
    ...(state.facing && { facing: flip(state.facing) }),
    ...(state.hinge && { hinge: state.hinge === 'left' ? 'right' : 'left' }),
    ...(state.variant && {
      variant: state.variant.replace(/_(left|right)$/u, (part) =>
        part === '_left' ? '_right' : '_left',
      ),
    }),
    ...(state.connections && { connections: remap(state.connections, flip) }),
  };
};

export const stateParts = (s: BlockState) => ({
  name: s.block,
  properties: blockProperties(s),
});
export const stateKey = (s: BlockState) =>
  formatBlockState(stateParts(s)) +
  (s.mountCollision
    ? '@' + JSON.stringify(s.mountCollision)
    : s.collision
      ? '#' + JSON.stringify(s.collision)
      : '');

export const stateLiteral = (state: BlockState, namespace = state.sourceNamespace) =>
  formatBlockState({
    name: namespace && !state.block.includes(':') ? namespace + state.block : state.block,
    properties: blockProperties(state),
  });
