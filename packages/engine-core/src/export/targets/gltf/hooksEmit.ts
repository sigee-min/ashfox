import { compareText } from '@ashfox/internal-contracts';
import {
  isArmorPieceMetaSchema,
  type ModelArmorMeta,
  type ModelRigMeta,
} from '../../../hooks/armor/contract';
import type { CompiledAnchor, HooksDocument } from '../../../hooks/contract';
import { emptyHooksDocument } from '../../../hooks/resolve';
import { extractEulerDegrees, extractEulerDegreesFromMat } from '../../../hooks/transform';
import { isMountRole, isWeaponMeta } from '../../../model/joint';
import { rigSocketProps, type RigSocketAuthoringTelemetry } from '../../../model/telemetry';
import { canonicalQuaternionFromEuler } from '../../../model/transform';
import { quatFromMat4 } from '../../../animation/quat';
import {
  identityMat4,
  invertAffineMat4,
  multiplyMat4,
  trsMat4,
  type Mat4,
} from '../../../math/affine';
import { isIdentityRotation } from '../../../math/vec3';
import type { GltfDocument, GltfNode } from './contract';

interface AppendHooksGltfOptions {
  readonly unitScale: number;
  readonly offset?: readonly [number, number, number];
  readonly rigContract?: string;
  readonly rigSockets?: readonly RigSocketAuthoringTelemetry[];
}

interface BoneLocalPose {
  readonly translation: [number, number, number];
  readonly rotation?: [number, number, number, number];
}

interface RootAshfoxExtras {
  readonly hooks?: HooksDocument;
  readonly weapon?: Readonly<Record<string, unknown>>;
  readonly rig?: ModelRigMeta;
  readonly armor?: ModelArmorMeta;
}

interface HookEmitCtx {
  readonly nodes: GltfNode[];
  readonly scenes: GltfDocument['scenes'];
  readonly boneMap: ReadonlyMap<string, number>;
  readonly worldMats: readonly Mat4[];
  readonly unitScale: number;
  readonly offset: readonly [number, number, number];
}

/** Re-expresses a model-space meter pose as `inverse(boneWorld) * world`, or root-offset pose without a bone. */
const localPoseUnderBone = (
  worldPos: readonly [number, number, number],
  worldRot: readonly [number, number, number, number] | undefined,
  offset: readonly [number, number, number],
  boneWorldMat: Mat4 | undefined,
): BoneLocalPose => {
  if (!boneWorldMat) {
    return {
      translation: [worldPos[0] + offset[0], worldPos[1] + offset[1], worldPos[2] + offset[2]],
      ...(worldRot ? { rotation: [worldRot[0], worldRot[1], worldRot[2], worldRot[3]] } : {}),
    };
  }
  const localMat = multiplyMat4(
    invertAffineMat4(boneWorldMat),
    trsMat4(worldPos, worldRot ?? [0, 0, 0, 1], [1, 1, 1]),
  );
  const q = quatFromMat4(localMat);
  return {
    translation: [localMat[12]!, localMat[13]!, localMat[14]!],
    ...(Math.abs(q[0]) + Math.abs(q[1]) + Math.abs(q[2]) > 1e-6
      ? { rotation: [q[0], q[1], q[2], q[3]] }
      : {}),
  };
};

const posedEmptyNode = (
  name: string,
  pose: BoneLocalPose | undefined,
  ashfox: Record<string, unknown>,
): GltfNode => ({
  name,
  ...(pose && pose.translation.some((v) => Math.abs(v) > 1e-6)
    ? { translation: pose.translation }
    : {}),
  ...(pose?.rotation ? { rotation: pose.rotation } : {}),
  extras: { ashfox },
});

const attachChild = (ctx: HookEmitCtx, parentIdx: number | undefined, childIdx: number): void => {
  const target =
    parentIdx !== undefined && ctx.nodes[parentIdx] ? parentIdx : ctx.scenes[0]?.nodes[0];
  if (target !== undefined && ctx.nodes[target]) {
    const parent = ctx.nodes[target]!;
    ctx.nodes[target] = { ...parent, children: [...(parent.children ?? []), childIdx] };
  } else if (ctx.scenes[0]) {
    ctx.scenes[0] = { ...ctx.scenes[0], nodes: [...ctx.scenes[0].nodes, childIdx] };
  }
};

const anchorHookExtras = (anchor: {
  placement?: string;
  aperture?: string;
  capability?: CompiledAnchor['capability'];
  id: string;
  schema: string;
  bone?: string;
  normal: readonly [number, number, number];
  mcBlock?: string;
  props: Readonly<Record<string, unknown>>;
}) => ({
  hook: {
    kind: 'anchor',
    id: anchor.id,
    schema: anchor.schema,
    ...(anchor.capability ? { capability: anchor.capability } : {}),
    ...(anchor.placement ? { placement: anchor.placement } : {}),
    ...(anchor.aperture ? { aperture: anchor.aperture } : {}),
    ...(anchor.bone ? { bone: anchor.bone } : {}),
    normal: anchor.normal,
    ...(anchor.mcBlock ? { mcBlock: anchor.mcBlock } : {}),
    props: anchor.props,
  },
});

const vecClose = (a: readonly number[], b: readonly number[], neg = false, eps = 1e-5): boolean => {
  const s = neg ? -1 : 1;
  return a.every((v, i) => Math.abs(v - s * b[i]!) <= eps);
};

const isMatchingDeclaredSocket = (
  nodes: readonly GltfNode[],
  boneIdx: number,
  existingIdx: number,
  socket: RigSocketAuthoringTelemetry,
  expected: GltfNode,
): boolean => {
  if (!nodes[boneIdx]?.children?.includes(existingIdx)) return false;
  const existing = nodes[existingIdx];
  const hook = existing?.extras?.ashfox?.hook as
    | {
        kind?: unknown;
        id?: unknown;
        schema?: unknown;
        bone?: unknown;
        props?: Readonly<Record<string, unknown>>;
      }
    | undefined;
  const eRot = existing?.rotation ?? [0, 0, 0, 1];
  const xRot = expected.rotation ?? [0, 0, 0, 1];
  return (
    hook?.kind === 'anchor' &&
    hook.id === socket.id &&
    hook.schema === 'rig.socket' &&
    hook.bone === socket.jointId &&
    hook.props?.contract === socket.contract &&
    vecClose(existing?.translation ?? [0, 0, 0], expected.translation ?? [0, 0, 0]) &&
    (vecClose(eRot, xRot) || vecClose(eRot, xRot, true))
  );
};

const appendAnchorAndHitzoneNodes = (ctx: HookEmitCtx, hooks: HooksDocument | undefined): void => {
  for (const anchor of hooks?.anchors ?? []) {
    const boneIdx = anchor.bone ? ctx.boneMap.get(anchor.bone) : undefined;
    const rot: [number, number, number] = [
      anchor.rotation[0],
      anchor.rotation[1],
      anchor.rotation[2],
    ];
    const pose = localPoseUnderBone(
      [
        anchor.position[0] * ctx.unitScale,
        anchor.position[1] * ctx.unitScale,
        anchor.position[2] * ctx.unitScale,
      ],
      isIdentityRotation(rot) ? undefined : canonicalQuaternionFromEuler(rot),
      ctx.offset,
      boneIdx === undefined ? undefined : ctx.worldMats[boneIdx],
    );
    attachChild(
      ctx,
      boneIdx,
      ctx.nodes.push(posedEmptyNode(`anchor_${anchor.id}`, pose, anchorHookExtras(anchor))) - 1,
    );
  }
  for (const hz of hooks?.colliders?.hitzones ?? []) {
    const boneIdx = ctx.boneMap.get(hz.bone);
    const pose = localPoseUnderBone(
      hz.center,
      undefined,
      ctx.offset,
      boneIdx === undefined ? undefined : ctx.worldMats[boneIdx],
    );
    const node = posedEmptyNode(`hitzone_${hz.id}`, pose, {
      hitzone: {
        id: hz.id,
        bone: hz.bone,
        shape: hz.shape,
        multiplier: hz.multiplier,
        tag: hz.tag,
        ...(hz.size ? { size: [...hz.size] } : {}),
        ...(hz.radius !== undefined ? { radius: hz.radius } : {}),
        ...(hz.height !== undefined ? { height: hz.height } : {}),
      },
    });
    attachChild(ctx, boneIdx, ctx.nodes.push(node) - 1);
  }
};

const collectRigSocketAnchors = (
  ctx: HookEmitCtx,
  rigSockets: readonly RigSocketAuthoringTelemetry[],
  existingHookAnchorIds: ReadonlySet<string>,
): CompiledAnchor[] => {
  const existingByName = new Map<string, number>();
  ctx.nodes.forEach((n, idx) => {
    if (n.name && !existingByName.has(n.name)) existingByName.set(n.name, idx);
  });
  const inv = ctx.unitScale > 0 ? 1 / ctx.unitScale : 1;
  const added: CompiledAnchor[] = [];
  for (const socket of rigSockets) {
    const boneIdx = ctx.boneMap.get(socket.jointId);
    if (boneIdx === undefined) continue;
    const boneWorld = ctx.worldMats[boneIdx];
    const localPos: [number, number, number] = [
      socket.origin[0] * ctx.unitScale,
      socket.origin[1] * ctx.unitScale,
      socket.origin[2] * ctx.unitScale,
    ];
    const localRotDeg = extractEulerDegrees([
      socket.xAxis ?? [1, 0, 0],
      socket.upAxis ?? [0, 1, 0],
      socket.zAxis ?? [0, 0, 1],
    ]);
    const localQuat = isIdentityRotation(localRotDeg)
      ? undefined
      : canonicalQuaternionFromEuler(localRotDeg);
    const worldMat = boneWorld
      ? multiplyMat4(boneWorld, trsMat4(localPos, localQuat ?? [0, 0, 0, 1], [1, 1, 1]))
      : undefined;
    const pose = worldMat
      ? localPoseUnderBone(
          [worldMat[12]!, worldMat[13]!, worldMat[14]!],
          quatFromMat4(worldMat),
          ctx.offset,
          boneWorld,
        )
      : localPoseUnderBone(localPos, localQuat, ctx.offset, undefined);
    const props = rigSocketProps(socket);
    const anchorName = `anchor_${socket.id}`;
    const expected = posedEmptyNode(
      anchorName,
      pose,
      anchorHookExtras({
        id: socket.id,
        schema: 'rig.socket',
        bone: socket.jointId,
        normal: [0, 1, 0],
        props,
      }),
    );
    const existingIdx = existingByName.get(anchorName);
    if (existingIdx !== undefined) {
      if (!isMatchingDeclaredSocket(ctx.nodes, boneIdx, existingIdx, socket, expected)) {
        throw new Error(
          `Hook anchor "${anchorName}" conflicts with declared rig socket "${socket.id}" on bone "${socket.jointId}".`,
        );
      }
    } else {
      const childIdx = ctx.nodes.push(expected) - 1;
      attachChild(ctx, boneIdx, childIdx);
      existingByName.set(anchorName, childIdx);
    }
    if (!existingHookAnchorIds.has(socket.id)) {
      added.push({
        id: socket.id,
        schema: 'rig.socket',
        position: worldMat
          ? [
              (worldMat[12]! - ctx.offset[0]) * inv,
              (worldMat[13]! - ctx.offset[1]) * inv,
              (worldMat[14]! - ctx.offset[2]) * inv,
            ]
          : [...socket.origin],
        normal: [0, 1, 0],
        rotation: worldMat ? extractEulerDegreesFromMat(worldMat, 4) : localRotDeg,
        space: '3d',
        parent: { kind: 'bone', id: socket.jointId },
        bone: socket.jointId,
        props,
      });
    }
  }
  return added;
};

// Game collision lives in the manifest. GLB keeps its anchors and hit-zone nodes.
const visualHooks = (hooks: HooksDocument | undefined) => {
  if (!hooks) return undefined;
  const { colliders: _colliders, ...visual } = hooks;
  return visual;
};

const mergeAshfoxExtras = (
  base: object | undefined,
  patch: RootAshfoxExtras,
): Record<string, unknown> => ({
  ...(base ?? {}),
  ashfox: {
    ...((base as { ashfox?: Record<string, unknown> } | undefined)?.ashfox ?? {}),
    ...(patch.hooks ? { hooks: patch.hooks } : {}),
    ...(patch.weapon ? { weapon: patch.weapon } : {}),
    ...(patch.rig ? { rig: patch.rig } : {}),
    ...(patch.armor ? { armor: patch.armor } : {}),
  },
});

const ensureArmorMount = (
  ctx: HookEmitCtx,
  armor: ModelArmorMeta | undefined,
): CompiledAnchor[] => {
  const rootBoneIdx =
    armor && !ctx.nodes.some((n) => n.name === 'anchor_mount')
      ? ctx.boneMap.get('root')
      : undefined;
  if (rootBoneIdx === undefined) return [];
  const mat = ctx.worldMats[rootBoneIdx];
  const inv = ctx.unitScale > 0 ? 1 / ctx.unitScale : 1;
  attachChild(
    ctx,
    rootBoneIdx,
    ctx.nodes.push(
      posedEmptyNode(
        'anchor_mount',
        undefined,
        anchorHookExtras({
          id: 'mount',
          schema: 'rig.anchor',
          bone: 'root',
          normal: [0, 1, 0],
          props: {},
        }),
      ),
    ) - 1,
  );
  return [
    {
      id: 'mount',
      schema: 'rig.anchor',
      position: mat
        ? [
            (mat[12]! - ctx.offset[0]) * inv,
            (mat[13]! - ctx.offset[1]) * inv,
            (mat[14]! - ctx.offset[2]) * inv,
          ]
        : [0, 0, 0],
      normal: [0, 1, 0],
      rotation: [0, 0, 0],
      space: '3d',
      parent: { kind: 'bone', id: 'root' },
      bone: 'root',
      props: {},
    },
  ];
};

const resolveArmorExtras = (hooks: HooksDocument | undefined): ModelArmorMeta | undefined => {
  const meta = hooks?.meta.find((m) => !m.target && isArmorPieceMetaSchema(m.schema));
  const rig = typeof meta?.props.rig === 'string' ? meta.props.rig : '';
  const slot = typeof meta?.props.slot === 'string' ? meta.props.slot : '';
  const clearanceU = meta?.props.clearance_u;
  if (!meta || !rig || !slot || typeof clearanceU !== 'number' || !Number.isFinite(clearanceU)) {
    return undefined;
  }
  const setId = typeof meta.props.set_id === 'string' ? meta.props.set_id : '';
  return { rig, slot, clearanceU, ...(setId ? { setId } : {}) };
};

const computeWorldMatrices = (nodes: readonly GltfNode[], roots: readonly number[]): Mat4[] => {
  const worldMats: Mat4[] = nodes.map(() => identityMat4());
  const stack = roots.map((idx) => ({ idx, parent: identityMat4() }));
  while (stack.length > 0) {
    const { idx, parent } = stack.pop()!;
    const node = nodes[idx];
    if (!node) continue;
    const mat = multiplyMat4(
      parent,
      trsMat4(
        node.translation ?? [0, 0, 0],
        node.rotation ?? [0, 0, 0, 1],
        node.scale ?? [1, 1, 1],
      ),
    );
    worldMats[idx] = mat;
    for (const child of node.children ?? []) stack.push({ idx: child, parent: mat });
  }
  return worldMats;
};

const hasGlbHookItems = (hooks: HooksDocument | undefined): hooks is HooksDocument =>
  Boolean(
    hooks &&
    (hooks.schemas.length ||
      hooks.anchors.length ||
      hooks.volumes.length ||
      hooks.cues.length ||
      hooks.meta.length ||
      hooks.zones.length ||
      hooks.colliders?.hitzones?.length ||
      hooks.damageState !== undefined),
  );

const equipmentExtras = (finalHooks: HooksDocument | undefined, contract?: string) => {
  const weaponMeta = finalHooks?.meta.find((m) => isWeaponMeta(m.schema));
  const hasOffhandGrip =
    finalHooks?.anchors.some((a) => a.schema === 'rig.socket' && a.props.role === 'support') ??
    false;
  const weapon = weaponMeta
    ? { ...weaponMeta.props, twoHanded: weaponMeta.props.hands === 2, hasOffhandGrip }
    : undefined;
  const rig: ModelRigMeta | undefined = contract
    ? {
        contract,
        slots: [
          ...new Set(
            (finalHooks?.anchors ?? [])
              .filter((a) => a.schema === 'rig.socket' && isMountRole(a.props.role))
              .map((a) => a.id),
          ),
        ].sort(compareText),
      }
    : undefined;
  return { weapon, rig };
};

const buildBoneIndexMap = (nodes: readonly GltfNode[]): ReadonlyMap<string, number> => {
  const boneMap = new Map<string, number>();
  nodes.forEach((node, index) => {
    if (node.extras?.ashfoxKind === undefined || node.extras.ashfoxKind === 'bone') {
      if (node.extras?.ashfoxId) boneMap.set(node.extras.ashfoxId, index);
      if (node.name && !boneMap.has(node.name)) boneMap.set(node.name, index);
    }
  });
  return boneMap;
};

/**
 * Append `anchor_<id>` Empty Nodes and canonical `extras.ashfox` metadata to a glTF document.
 * Emits all compiled `rigSockets` and explicit hooks as bone-parented empty nodes.
 */
export const appendHooksToGltfDocument = <T extends GltfDocument>(
  document: T,
  hooks: HooksDocument | undefined,
  options: AppendHooksGltfOptions,
): T => {
  const hasRigSockets = (options.rigSockets?.length ?? 0) > 0;
  if (!hasGlbHookItems(hooks) && !hasRigSockets && !options.rigContract) return document;
  const nodes = document.nodes.map((n) => ({
    ...n,
    ...(n.children ? { children: [...n.children] } : {}),
  }));
  const scenes = document.scenes.map((s) => ({ ...s, nodes: [...s.nodes] }));
  const ctx: HookEmitCtx = {
    nodes,
    scenes,
    boneMap: buildBoneIndexMap(document.nodes),
    worldMats: computeWorldMatrices(nodes, scenes[0]?.nodes ?? []),
    unitScale: options.unitScale,
    offset: options.offset ?? [0, 0, 0],
  };
  appendAnchorAndHitzoneNodes(ctx, hooks);
  const autoAnchors = hasRigSockets
    ? collectRigSocketAnchors(
        ctx,
        options.rigSockets!,
        new Set((hooks?.anchors ?? []).map((a) => a.id)),
      )
    : [];
  const armor = resolveArmorExtras(hooks);
  autoAnchors.push(...ensureArmorMount(ctx, armor));
  const combined =
    autoAnchors.length === 0
      ? hooks
      : hooks
        ? { ...hooks, anchors: [...hooks.anchors, ...autoAnchors] }
        : { ...emptyHooksDocument('asset'), anchors: autoAnchors };
  const finalHooks = visualHooks(combined);
  const { weapon, rig } = equipmentExtras(finalHooks, options.rigContract);
  const rootExtras: RootAshfoxExtras = { hooks: finalHooks, weapon, rig, armor };
  if ((rig || armor) && scenes[0]) {
    scenes[0] = { ...scenes[0], extras: mergeAshfoxExtras(scenes[0].extras, { rig, armor }) };
  }
  const rootIdx = scenes[0]?.nodes[0];
  if ((finalHooks || rig || armor) && rootIdx !== undefined && nodes[rootIdx]) {
    nodes[rootIdx] = {
      ...nodes[rootIdx]!,
      extras: mergeAshfoxExtras(nodes[rootIdx]!.extras, rootExtras),
    };
  }
  return {
    ...document,
    scenes,
    nodes,
    extras:
      finalHooks || rig || armor ? mergeAshfoxExtras(document.extras, rootExtras) : document.extras,
  };
};
