import { hangingEmissions } from '../../../../../library/sdk/language/interior';
import { STATION_HOOK } from './contract';
import type { CompiledAnchor } from '../../../hooks/contract';
import { facingToNormal, transformAnchor, transformPoint } from '../../../hooks/transform';
import type { Vec3 } from '../../../model/identity';
import { add3, scale3 } from '../../../math/vec3';
import { CARDINAL_FACINGS } from '../../../project/structure/facings';
import { northForwardInstanceYaw } from '../gridQuery';
import {
  SUBVOXEL_UNITS_PER_BLOCK as U,
  type PlayableInteriorHook,
  type InteriorRoomInput,
} from './contract';
import type { CustomPropMount } from './types';

const mountAnchor = (socket: CompiledAnchor, mount: CustomPropMount, room: string) => {
  const id = [room, mount.id, socket.id].join(':');
  const { schema, props, position, normal, rotation, space } = socket;
  const turn = {
    kind: 'rotate',
    degrees: [0, northForwardInstanceYaw(mount.facing, mount.rotation_y_deg), 0],
  } as const;
  const light = schema === 'std.toggle_light';
  const seat = schema === 'std.sit';
  const door = schema === 'std.door_slide' || schema === 'std.door_hinge';
  // Hinge offsets are block vectors. Rotate them without applying the mount translation.
  const offset = props.pivot_offset as Vec3 | undefined;
  const anchor: CompiledAnchor = {
    id,
    schema,
    position: scale3(position, 1 / U),
    normal,
    rotation,
    space,
    room,
    parent: { kind: 'room', id: room },
    props: light
      ? { ...props, light_id: id }
      : seat
        ? { ...props, prop_id: mount.id }
        : door
          ? {
              ...props,
              ...(offset ? { pivot_offset: transformPoint(offset, [turn]) } : {}),
              target_id: [room, mount.id, props.target_id ?? socket.id].join(':'),
            }
          : props,
  };
  return transformAnchor(anchor, {
    postTransforms: [turn, { kind: 'translate', offset: scale3(mount.at_16, 1 / U) }],
  });
};

export const mountAnchors = (room: InteriorRoomInput, mounts: readonly CustomPropMount[]) => {
  const profiles = new Map(room.props?.map((s) => [s.id, s.profile]));
  const anchors: CompiledAnchor[] = [];
  const hangingLights: Vec3[] = [];
  for (const mount of mounts) {
    const profile = profiles.get(mount.id);
    if (!profile) continue;
    const hanging = profile.mount === 'ceiling' && profile.activities.includes('illuminate');
    for (const socket of profile.sockets) {
      const anchor = mountAnchor(socket, mount, room.room_id);
      anchors.push(anchor);
      if (
        hanging &&
        socket.schema === 'std.toggle_light' &&
        (socket.props.emission === hangingEmissions.lantern ||
          socket.props.emission === hangingEmissions.soul)
      )
        hangingLights.push(anchor.position);
    }
  }
  return { anchors, hangingLights };
};

export const interactionForAnchor = ({
  schema,
  id,
  position,
  normal,
  props,
}: CompiledAnchor): PlayableInteriorHook[] => {
  const facing =
    CARDINAL_FACINGS.find((dir) => facingToNormal(dir).every((v, i) => v === normal[i])) ?? 'south';
  switch (schema) {
    case 'std.door_hinge':
    case 'std.door_slide':
      return [
        {
          kind: schema === 'std.door_hinge' ? 'hinge' : 'slide',
          id,
          position,
          facing,
          pivot: props.pivot_offset ? add3(position, props.pivot_offset as Vec3) : position,
          travel: Number(schema === 'std.door_hinge' ? props.swing_deg : props.travel),
          target_id: String(props.target_id),
        },
      ];
    case 'std.toggle_light':
      return [
        {
          kind: 'toggle_light',
          id,
          position,
          color: String(props.color),
          default_on: Boolean(props.default_on),
          light_id: id,
          emission: {
            ...(typeof props.radius === 'number' ? { radius: props.radius } : {}),
            ...(typeof props.intensity === 'number' ? { intensity: props.intensity } : {}),
            ...(props.emission
              ? {
                  kind: props.emission as import('../../../../../library/sdk/language/interior').LightEmission,
                }
              : {}),
          },
        },
      ];
    case 'std.sit':
      return [
        {
          kind: 'sit',
          id,
          position,
          facing,
          seat_height_16: Number(props.height_offset) * U,
          prop_id: String(props.prop_id),
        },
      ];
    case 'std.sfx':
      return loopEmitter(id, position, props);
    case 'std.station':
      return [
        { kind: STATION_HOOK, id, position, facing, station_kind: String(props.station_kind) },
      ];
    default:
      return [];
  }
};

const loopEmitter = (
  id: string,
  position: Vec3,
  props: CompiledAnchor['props'],
): PlayableInteriorHook[] => {
  return props.loop && typeof props.cue_kind === 'string'
    ? [
        {
          kind: 'audio_emitter',
          id,
          position,
          cue_kind: props.cue_kind,
          sound_id: String(props.sound),
          radius: Number(props.radius),
          gain_db: Number(props.gain_db ?? 0),
        },
      ]
    : [];
};
