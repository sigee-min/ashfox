import { LIGHT_PARTS } from '../../../hooks/contract';
import type {
  RegionalTarget,
  EmitterRange,
  RegionalArchetype,
  RegionalLightMember,
} from '../../../../../library/sdk/spec/regionalIndex';
import type { ModelCompileProduct } from '../../../compiler/directory/models';
import { modelFrame } from '../../../compiler/assets/modelFrame';
import { TRIANGLE_OWNERS, type GltfDocument, type FaceOwner } from './contract';

const duplicate = (parts: string[]) => new Set(parts).size !== parts.length;

/** Resolve authored paths before the material compiler loses component boundaries. */
export const modelOwners = ({ hooks, model, sourcePath }: ModelCompileProduct) => {
  const anchors = hooks?.anchors.filter((a) => a.schema === 'std.toggle_light') ?? [];
  const owners = new Map<string, FaceOwner>();
  const keys: string[] = [];
  const groups = modelFrame(model).lightParts;
  const heads = anchors.length
    ? anchors.map(({ id, [LIGHT_PARTS]: parts }) => ({ id, ...parts }))
    : groups.map((parts) => ({
        id: parts[0]!,
        emits: [...parts],
        span: undefined,
        exclude: undefined,
      }));
  // One source owns its whole fitting. Multiple heads have disjoint masks.
  const fitting =
    heads.length === 1
      ? Object.keys(model.scene.nodes).filter(
          (id) => !['bone', 'locator'].includes(model.scene.nodes[id]!.kind),
        )
      : undefined;
  const luminous = new Set(groups.flat());
  for (const { id: key, span, emits: explicit, exclude: mask } of heads) {
    const context =
      (span ? span.file + ':' + span.start.line + ':' + span.start.column : sourcePath) +
      ' anchor ' +
      key;
    if (!explicit && luminous.size && (anchors.length > 1 || groups.length > 1))
      throw new Error(context + ' requires explicit emits for ambiguous luminous parts');
    const emits = explicit ?? [...luminous];
    const exclude = mask ?? fitting ?? emits;
    if (duplicate(emits) || duplicate(exclude)) throw new Error(context + ' repeats a part');
    keys.push(key);
    for (const id of new Set([...emits, ...exclude])) {
      const node = model.scene.nodes[id];
      if (
        !node ||
        ['bone', 'locator'].includes(node.kind) ||
        (emits.includes(id) && !luminous.has(id))
      )
        throw new Error(context + ' invalid emitter part ' + id);
      if (owners.has(id)) throw new Error(context + ' conflicting emitter part ' + id);
      owners.set(id, {
        key,
        emits: emits.includes(id),
        exclude: exclude.includes(id),
      });
    }
  }
  return { keys, owners };
};

const extend = (ranges: EmitterRange[], m: number, p: number, start: number) => {
  const prev = ranges.at(-1);
  if (prev && prev[0] === m && prev[1] === p && prev[2] + prev[3] === start)
    ranges[ranges.length - 1] = [m, p, prev[2], prev[3] + 3];
  else ranges.push([m, p, start, 3]);
};

/** Read the order selected by the final mesh encoder. Never publish compiler labels in the GLB. */
export const packedTargets = (
  document: GltfDocument,
  role: RegionalTarget['role'],
  keys: readonly string[] = [],
): RegionalTarget[] => {
  const targets = new Map<
    string,
    { faces: EmitterRange[]; exclude: EmitterRange[]; joints: Set<number> }
  >();
  for (const key of keys) targets.set(key, { faces: [], exclude: [], joints: new Set() });
  for (const [m, mesh] of (document.meshes ?? []).entries()) {
    for (const [p, part] of mesh.primitives.entries()) {
      part[TRIANGLE_OWNERS]?.forEach((o, t) => {
        if (!o || (o.trim && !o.key)) return;
        const target = targets.get(o.key) ?? {
          faces: [],
          exclude: [],
          joints: new Set<number>(),
        };
        targets.set(o.key, target);
        if (o.emits) extend(target.faces, m, p, t * 3);
        if (o.exclude) extend(target.exclude, m, p, t * 3);
        for (const joint of o.joints ?? []) target.joints.add(joint);
      });
    }
  }
  return [...targets].map(([key, { faces, exclude, joints }]) => ({
    key,
    role,
    faces,
    exclude,
    joints: [...joints].sort((a, b) => a - b),
  }));
};

const sourceMembers = (kind: RegionalArchetype, kinds: readonly RegionalArchetype[]) => {
  const local = new Map<string, RegionalLightMember>();
  const add = (member: RegionalLightMember) => {
    if (local.has(member.id)) throw new Error(kind.id + ' conflicting emitter ' + member.id);
    local.set(member.id, member);
  };
  const targets = [...(kind.targets ?? [])];
  for (const [target, t] of targets.entries()) add({ id: t.key, target });
  for (const [prop, mount] of (kind.interior?.props ?? []).entries()) {
    if (!mount.occurrence) continue;
    for (const [target, t] of (kinds[mount.archetype]!.targets ?? []).entries()) {
      add({ id: mount.occurrence + ':' + t.key, target, prop });
    }
  }
  const bind = (id: string, owner: string) => {
    const member = local.get(id);
    if (!member) throw new Error(kind.id + ' missing emitter binding ' + id);
    // Switched mounts are singletons. Only the chosen cell surrounds the point source.
    if (id !== owner && member.prop === undefined) {
      targets[member.target] = { ...targets[member.target]!, exclude: [] };
    }
    return member;
  };
  return { local, targets, bind };
};

/** Link after sorting mounted occurrences and assigning shared archetype numbers. */
export const bindSources = (
  kind: RegionalArchetype,
  kinds: readonly RegionalArchetype[],
): RegionalArchetype => {
  const switches = kind.interior?.rooms.flatMap((room) => room.emitters) ?? [];
  if (!kind.lights?.length && !switches.length) return kind;
  const { local, targets, bind } = sourceMembers(kind, kinds);
  for (const { id } of switches)
    if (!local.has(id)) throw new Error(kind.id + ' missing switched emitter ' + id);
  if (!kind.lights) return kind;
  const lights = kind.lights.map((lamp, at) => {
    if (lamp.sourceKind === 'poi') {
      if (kind.targets?.length && kind.targets.length !== kind.lights!.length)
        throw new Error(kind.id + ' ambiguous fixture heads');
      if (!targets[at])
        targets.push({
          key: lamp.id,
          role: 'exterior',
          faces: [],
          exclude: [],
          joints: [],
        });
      if (targets[at]!.key !== lamp.id)
        throw new Error(kind.id + ' mismatched fixture head ' + lamp.id);
      return lamp;
    }
    const members = lamp.members.map(({ id }) => bind(id, lamp.id));
    // The wire id names the sorted group, independently of its physical shadow origin.
    return { ...lamp, id: members[0]!.id, members };
  });
  return { ...kind, lights, ...(targets.length ? { targets } : {}) };
};
