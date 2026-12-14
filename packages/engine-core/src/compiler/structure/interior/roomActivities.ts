import { round4 } from '@ashfox/internal-contracts';
import { tagMatcher, type TagQuery } from '../../assets/tagQuery';
import type { InteriorPropSpec, InteriorRoomInput } from './contract';

export const matchingPlacements = (props: readonly InteriorPropSpec[], query: TagQuery) => {
  const match = tagMatcher(query);
  return props.filter((prop) => prop.profile && match(prop.profile.tags)).length;
};

export const evaluateRoomActivities = (room: InteriorRoomInput) => {
  const required = room.program?.slots.filter((slot) => slot.required) ?? [];
  const missing: string[] = [];
  for (const { activity, query, count } of required) {
    const found = matchingPlacements(room.props ?? [], query);
    if (found < (count?.[0] ?? 1)) missing.push(activity);
  }
  return {
    missing,
    ratio: required.length ? round4((required.length - missing.length) / required.length) : 1,
  };
};
