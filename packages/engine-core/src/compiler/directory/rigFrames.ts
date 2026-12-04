import type { CompiledAnchor, HookTransformContext, HooksDocument } from '../../hooks/contract';
import { emptyHooksDocument } from '../../hooks/resolve';
import { extractEulerDegrees, propagateHooksTransforms } from '../../hooks/transform';
import type { Vec3 } from '../../model/identity';
import type { AssetAuthoringTelemetry } from '../../model/telemetry';

/** Schema ids for the rig frames lowered into hooks; SDKs mount equipment on `rig.socket`. */
const RIG_ANCHOR_SCHEMA = 'rig.anchor';
const RIG_SOCKET_SCHEMA = 'rig.socket';

const UP: Vec3 = Object.freeze([0, 1, 0]);

const frameAnchor = (
  id: string,
  schema: string,
  joint: string,
  origin: Vec3,
  rotation: Vec3,
  props: CompiledAnchor['props'],
): CompiledAnchor =>
  Object.freeze({
    id,
    schema,
    position: origin,
    normal: UP,
    rotation,
    space: '3d',
    parent: Object.freeze({ kind: 'bone', id: joint }),
    bone: joint,
    props: Object.freeze(props),
  });

/**
 * Rig `anchor` and `socket` frames as joint-parented hook anchors, so `.hooks.json`, the glb
 * `anchor_<id>` empties and the SDKs read one frame per id (origin plus full socket axes).
 */
const rigFrameAnchors = (telemetry: AssetAuthoringTelemetry): readonly CompiledAnchor[] => [
  ...(telemetry.anchors ?? []).map((a) =>
    frameAnchor(a.id, RIG_ANCHOR_SCHEMA, a.jointId, a.offset, [0, 0, 0], {}),
  ),
  ...(telemetry.rigSockets ?? []).map((s) =>
    frameAnchor(
      s.id,
      RIG_SOCKET_SCHEMA,
      s.jointId,
      s.origin,
      extractEulerDegrees([s.xAxis ?? [1, 0, 0], s.upAxis ?? UP, s.zAxis ?? [0, 0, 1]]),
      { contract: s.contract },
    ),
  ),
];

/** Fails when an authored hook anchor reuses a rig anchor/socket id: one id, one frame. */
export const mergeRigFrames = (
  assetId: string,
  hooks: HooksDocument | undefined,
  telemetry: AssetAuthoringTelemetry | undefined,
  context: HookTransformContext,
): { readonly hooks?: HooksDocument; readonly duplicate?: string } => {
  const frames = telemetry ? rigFrameAnchors(telemetry) : [];
  if (frames.length === 0) return hooks ? { hooks } : {};
  const base = hooks ?? emptyHooksDocument(assetId);
  const authored = new Set(base.anchors.map((a) => a.id));
  const duplicate = frames.find((f) => authored.has(f.id));
  if (duplicate) return { duplicate: duplicate.id };
  const placed = propagateHooksTransforms(
    { ...emptyHooksDocument(assetId), anchors: frames },
    context,
  );
  return {
    hooks: Object.freeze({ ...base, anchors: Object.freeze([...placed.anchors, ...base.anchors]) }),
  };
};
