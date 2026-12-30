import { compareText } from '@ashfox/internal-contracts';
import type { ExportAdaptedDocument } from '../../../adapter';
import type { BinaryExportFile } from '../../../contract';
import type { GltfDocument, GltfNode } from '../contract';
import { GltfBinaryWriter } from '../mesh/binary';
import { buildGlb } from '../mesh/glb';
import { buildRestMaps } from '../scene';
import { compileGltfAnimations } from './animation';

function motionTargets(
  model: GltfDocument,
  nodes: GltfNode[],
  index: Map<string, number>,
  anchors: Set<string>,
) {
  const targets = nodes.map((n) => ({ ...n, ...(n.children && { children: [...n.children] }) }));
  for (const id of anchors) {
    const matches = model.nodes.filter((n) => n.extras?.ashfox?.hook?.id === id);
    if (index.has(id) && !matches.length) continue;
    if (index.has(id)) throw new Error('Ambiguous motion anchor ' + id);
    if (matches.length !== 1) throw new Error('Missing or ambiguous motion anchor ' + id);
    const { name, translation, rotation, scale, extras } = matches[0]!;
    const parent = index.get(String(extras!.ashfox!.hook!.bone));
    if (parent === undefined) throw new Error('Motion anchor requires a joint: ' + id);
    (targets[parent]!.children ??= []).push(targets.length);
    targets.push({
      name,
      ...(translation && { translation }),
      ...(rotation && { rotation }),
      ...(scale && { scale }),
      extras: { ashfox: { hook: { kind: 'anchor', id } } },
    });
  }
  return targets;
}
function motionSkeleton(model: GltfDocument) {
  const nodes: GltfNode[] = [];
  const nodeIndexById = new Map<string, number>();
  const roots: number[] = [];
  for (const { name, translation, rotation, scale, extras } of model.nodes) {
    const joint = extras?.ashfox;
    if (!joint?.id || !joint.motionChannels) continue;
    const { hook, hooks, hitzone, weapon, rig, armor, ...binding } = joint;
    nodeIndexById.set(joint.id, nodes.length);
    nodes.push({
      name,
      ...(translation && { translation }),
      ...(rotation && { rotation }),
      ...(scale && { scale }),
      extras: { ashfox: binding },
    });
  }
  nodes.forEach((node, i) => {
    const parent = node.extras!.ashfox!.parentId;
    if (!parent) roots.push(i);
    else (nodes[nodeIndexById.get(parent)!]!.children ??= []).push(i);
  });
  return { nodes, nodeIndexById, roots };
}
function requiredMotionAnchors(
  selected: ExportAdaptedDocument['animations'][string][],
  nodes: GltfNode[],
  nodeIndexById: Map<string, number>,
) {
  const anchors = new Set<string>();
  for (const clip of selected) {
    for (const ch of Object.values(clip.channels)) {
      const joint = nodes[nodeIndexById.get(ch.targetNodeId)!]?.extras?.ashfox;
      if (!joint?.motionChannels?.includes(ch.property))
        throw new Error('Unavailable motion target ' + ch.targetNodeId + '.' + ch.property);
    }
    for (const { anchor } of clip.cues ?? []) if (anchor) anchors.add(anchor);
  }
  return anchors;
}
export function motionFiles(
  doc: ExportAdaptedDocument,
  model: GltfDocument,
  scale: number,
): BinaryExportFile[] {
  const clips = Object.values(doc.animations);
  const sets = new Set(clips.flatMap((c) => (c.motionSet ? [c.motionSet] : [])));
  if (!sets.size) return [];
  if (!model.skins?.length) throw new Error('Motion sets require a skinned model');
  const { nodes, nodeIndexById, roots } = motionSkeleton(model);
  const rest = buildRestMaps(
    [...nodeIndexById.keys()].map((id) => doc.scene.nodes[id]!),
    doc,
    scale,
  );
  return [...sets].sort(compareText).map((set) => {
    const selected = clips.filter((c) => c.motionSet === set);
    const anchors = requiredMotionAnchors(selected, nodes, nodeIndexById);
    const writer = new GltfBinaryWriter();
    const animations = compileGltfAnimations(
      doc,
      { writer, nodeIndexById, ...rest, unitScale: scale },
      set,
    );
    if (animations.length !== selected.length) throw new Error('Empty motion in ' + set);
    const result = writer.assembleDocument({
      name: set,
      rootNodes: roots,
      nodes: motionTargets(model, nodes, nodeIndexById, anchors),
      animations,
    });
    const samples = animations
      .flatMap((a) => a.channels.map((c) => a.samplers[c.sampler]!))
      .reduce((sum, s) => sum + 20 * result.document.accessors![s.input]!.count, 0);
    if (samples > 2 * 1024 * 1024)
      throw new Error('Motion set exceeds decoded sample budget: ' + set);
    const data = buildGlb(result.document, result.binary);
    if (data.length > 512 * 1024) throw new Error('Motion set exceeds 512 KiB: ' + set);
    return {
      kind: 'binary',
      role: 'buffer',
      path: 'motions/' + set + '.motion.glb',
      contentType: 'model/gltf-binary',
      data,
    };
  });
}
