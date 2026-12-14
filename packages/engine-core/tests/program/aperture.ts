import assert from 'node:assert/strict';
import {
  bakeModelCrowdBat,
  sha256ByteDigest,
  float16ToFloat32,
  compileModelGlbBytes,
  evaluateAssetQuality,
  openAssetProject,
  rasterizeTexture,
  type PlaneNode,
  type ProjectDocument,
} from '../../src';
import {
  isExpressionVariantNode,
  indexExpressionSlots,
  expressionSlotName,
} from '../../src/model/expression';
const expressionVariantName = (node: Parameters<typeof expressionSlotName>[0]) =>
  indexExpressionSlots([node]).get(expressionSlotName(node) ?? '')?.[0]?.nodes[0]?.variant ?? null;
import { loadSlicedShowcaseWorkspace, loadStdLibsCached } from '../support/showcasecache';
import { compileDirectoryWorkspace } from '../support/camera';
import { parseGlb, readAccessor } from './blockglb';

const heroes = ['tideline_heron', 'climbing_gecko', 'gliding_ray', 'orchard_automaton'];
const { cfg, files } = loadSlicedShowcaseWorkspace({ models: heroes });
const compile = (change: (s: string) => string) =>
  compileDirectoryWorkspace(
    cfg,
    files.map((f) => ({ ...f, source: change(f.source) })),
    loadStdLibsCached(),
  );
const documents = (change: (s: string) => string) => {
  const result = compile(change);
  assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
  return result.products.map((p) => {
    assert.equal(p.kind, 'model');
    const gates = evaluateAssetQuality({ model: p.model, telemetry: p.telemetry }).hardGates;
    assert.deepEqual(
      gates.filter((g) => !g.passed),
      [],
    );
    const r = openAssetProject({
      workspace: p.workspace,
      entry: p.entry,
      identity: { id: p.model.name, revision: 'r1', createdAt: '2026-01-01T00:00:00.000Z' },
    });
    assert.ok(r.ok);
    return r.project.document;
  });
};

const verifyRows = (doc: ProjectDocument, planes: PlaneNode[], variants: string[]) => {
  const ref = planes[0]!;
  const raster = rasterizeTexture(doc, doc.textures[ref.faces.front.textureId!]!);
  const rgba = raster.rgba.copy();
  const charts = variants.map((v) => {
    const plane = planes.find((n) => expressionVariantName(n) === v)!;
    assert.equal(plane.parentId, ref.parentId);
    assert.deepEqual(plane.transform.position, ref.transform.position);
    assert.deepEqual(plane.basis, ref.basis);
    assert.deepEqual(plane.size, ref.size);
    const [x, y, right, bottom] = plane.faces.front.uv!;
    assert.equal(plane.faces.front.rotation, 0);
    return Array.from({ length: bottom - y }, (_, row) => {
      const start = ((row + y) * raster.width + x) * 4;
      const bytes = rgba.slice(start, start + 4 * (right - x));
      assert.ok(bytes.every((b, k) => k % 4 !== 3 || b === 255));
      return bytes;
    });
  });
  const front = ref.size[0] === 6;
  for (const col of front ? [1, 7] : [1]) {
    const rows = charts.map((chart) =>
      chart.slice(+front, +front + 4).map((row) => row.slice(col * 4, (col + 4) * 4).join(',')),
    );
    const open = rows[0]!;
    for (const [stage, pose] of rows.entries()) {
      // Every remaining iris row must be byte-identical to the same row in the open chart.
      const visible = pose.filter((pixels, y) => pixels === open[y]);
      assert.equal(visible.length, 4 - stage, doc.name + ' ' + variants[stage]);
    }
    assert.equal(new Set(rows[4]).size, 2);
  }
};

interface Clip {
  readonly name: string;
  readonly channels: readonly { target: { node: number; path: string }; sampler: number }[];
  readonly samplers: readonly { input: number; output: number; interpolation: string }[];
}
const exported = (bytes: Uint8Array) => {
  const { doc, bin } = parseGlb(bytes);
  const animations = (doc as typeof doc & { animations: Clip[] }).animations;
  return animations.map((clip) => ({
    name: clip.name,
    tracks: clip.channels.map(({ target, sampler }) => {
      const s = clip.samplers[sampler]!;
      return {
        id: doc.nodes[target.node]!.name,
        path: target.path,
        mode: s.interpolation,
        times: readAccessor(doc, bin, s.input),
        values: readAccessor(doc, bin, s.output),
      };
    }),
  }));
};

type Track = ReturnType<typeof exported>[number]['tracks'][number];
const sample = (tracks: Track[], time: number) => {
  const on = tracks.filter((track) => {
    let i = track.times.length - 1;
    while (i >= 0 && track.times[i]! > time) i--;
    assert.ok(i >= 0);
    const v = track.values[i * 3]!;
    assert.ok(v === 0 || v === 1);
    assert.equal(track.values[i * 3 + 1], v);
    assert.equal(track.values[i * 3 + 2], v);
    return v === 1;
  });
  assert.equal(on.length, 1, String(time));
  return on[0]!.id!;
};

const verifyTimeline = (
  tracks: Track[],
  planes: PlaneNode[],
  variants: string[],
  duration: number,
) => {
  const group = tracks.filter((t) => planes.some((p) => p.id === t.id));
  assert.equal(group.length, 5);
  assert.ok(group.every((t) => t.mode === 'STEP' && t.path === 'scale'));
  const at = (t: number) =>
    expressionVariantName(planes.find((p) => p.id === sample(group, (t + duration) % duration))!);
  const times = Array.from({ length: duration * 500 }, (_, i) => i / 500);
  const poses = times.map(at);
  const changes = poses.filter((v, i) => v !== poses[i - 1]);
  const cycle = [...variants, ...variants.slice(0, -1).reverse()];
  assert.deepEqual(changes, changes.length > cycle.length ? [...cycle, ...cycle.slice(1)] : cycle);
  assert.equal(at(-0.001), variants[0]);
  assert.equal(at(duration + 0.001), variants[0]);
  for (let i = times.length - 1; i >= 0; i--) assert.equal(at(times[i]!), poses[i]);
  const first = poses.indexOf(variants[1]!);
  const contact = poses.indexOf(variants[4]!);
  const reopen = poses.indexOf(variants[3]!, contact);
  const restored = poses.indexOf(variants[0]!, reopen);
  assert.ok(contact - first < restored - reopen && reopen - contact >= 12);
  return contact;
};

const verify = async (doc: ProjectDocument, reference: ProjectDocument, variants: string[]) => {
  const planes = Object.values(doc.scene.nodes).filter(
    (n): n is PlaneNode => n.kind === 'plane' && isExpressionVariantNode(n),
  );
  const groups = new Map<string, PlaneNode[]>();
  for (const plane of planes) {
    const key = plane.basis.normal.join(',');
    groups.set(key, [...(groups.get(key) ?? []), plane]);
  }
  assert.equal(groups.size, doc.name === 'orchard_automaton' ? 1 : 2);
  for (const group of groups.values()) verifyRows(doc, group, variants);
  const clips = exported(await compileModelGlbBytes(doc, { includeLods: true }));
  const baseline = exported(await compileModelGlbBytes(reference, { includeLods: true }));
  assert.equal(clips.length, 2);
  for (const clip of clips) {
    const animation = Object.values(doc.animations).find((a) => a.name === clip.name)!;
    const motion = clip.tracks.filter((t) => !planes.some((p) => p.id === t.id));
    assert.deepEqual(motion, baseline.find((c) => c.name === clip.name)!.tracks);
    const contacts = [...groups.values()].map((group) =>
      verifyTimeline(clip.tracks, group, variants, animation.durationSeconds),
    );
    assert.equal(new Set(contacts).size, groups.size);
  }
};

export async function checkApertures() {
  const baseline = documents((s) =>
    (s.includes('expression_slot') && !s.includes('stamp glance')
      ? s.replace('import "std/model/face/expressions" as lids;', '')
      : s
    ).replace(/expression gaze \{[^}]*\}/gu, ''),
  );
  const variants = ['neutral', 'lowered', 'half', 'slit', 'shut'];
  const names = ['dawn', 'veil', 'mist', 'dusk', 'night'];
  for (const [rename, order] of [
    [false, variants],
    [true, names],
  ] as const) {
    const models = documents((s) =>
      rename
        ? s
            .replace(/\bgaze\b/gu, 'portal')
            .replace(/\b(neutral|lowered|half|slit|shut)\b/gu, (v) => names[variants.indexOf(v)]!)
        : s,
    );
    assert.equal(models.length, 4);
    for (const doc of models)
      await verify(
        doc,
        baseline.find((b) => b.name === doc.name)!,
        order,
      );
  }
  for (const [from, to, code] of [
    ['lowered, half', 'lowered, missing', 'asset.invalid-expression-variant'],
    ['lowered, half', 'half, half', 'asset.invalid-motion-key'],
    ['close lids.QuickLids.close', 'close 0s', 'asset.invalid-motion-key'],
    ['close lids.QuickLids.close', 'close 1s', 'asset.invalid-motion-key'],
    ['at 1.28s', 'at 1.25s = neutral; at 1.28s', 'asset.invalid-motion-key'],
    ['1.28s..1.315s', '1.28s', 'asset.invalid-motion-key'],
  ] as const) {
    const result = compile((s) => s.replace(from, to));
    assert.ok(
      !result.ok && result.diagnostics.some((d) => d.code === code),
      result.ok ? '' : JSON.stringify(result.diagnostics),
    );
  }
}

export async function checkBoundarySchedules(
  scheduleSource: (key: string) => string,
  compileOne: (source: string) => ReturnType<typeof compileDirectoryWorkspace>,
  openModel: (result: ReturnType<typeof compileDirectoryWorkspace>) => ProjectDocument,
) {
  const start = (close: string) =>
    `at 0.1s..0.2s = blink via (screech) close ${close}s reopen 0.1s stagger 0s;`;
  for (const close of ['0.1', '0.1000000005']) {
    await checkBoundaryKeys(openModel(compileOne(scheduleSource(start(close)))), 'screech', [
      0,
      Math.fround(0.2),
    ]);
  }
  for (const key of [
    start('0.100000002'),
    'at 1s..1.00000001s = blink;',
    'at 1s..1.00000001s = blink via (screech) close 0.1s reopen 0.1s stagger 0s;',
  ]) {
    const input = scheduleSource(key);
    const failed = compileOne(input);
    assert.ok(!failed.ok);
    const error = failed.diagnostics.find((d) => d.code === 'asset.invalid-motion-key');
    assert.equal(
      error?.location?.span?.start.offset,
      input.indexOf(key),
      JSON.stringify(failed.diagnostics),
    );
  }
  const adjacent = scheduleSource('at 1s..1.00000012s = blink; at 1.00000012s = screech;');
  const document = openModel(compileOne(adjacent));
  await checkBoundaryKeys(document, 'blink', [1]);
  await checkBoundaryKeys(document, 'screech', [Math.fround(1.00000012), 2]);
}

async function checkBoundaryKeys(document: ProjectDocument, variant: string, times: number[]) {
  const id = 'b/root/head/face/' + variant;
  const animation = Object.values(document.animations)[0]!;
  const channels = Object.values(animation.channels).filter((c) => c.property === 'scale');
  const keys = channels.find((c) => c.targetNodeId === id)!.keys;
  assert.deepEqual(
    keys.filter((k) => k.value[0] === 1).map((k) => k.timeSeconds),
    times,
  );
  const [clip] = exported(await compileModelGlbBytes(document));
  const tracks = clip!.tracks.filter((t) => t.path === 'scale');
  for (const channel of channels) {
    const track = tracks.find((t) => t.id === channel.targetNodeId)!;
    assert.equal(track.times[0], 0);
    assert.ok(track.times.every((t, i) => !i || track.times[i - 1]! < t));
    assert.deepEqual(
      [...track.times],
      channel.keys.map((k) => Math.fround(k.timeSeconds)),
    );
  }
  const track = tracks.find((t) => t.id === id)!;
  assert.deepEqual(
    [...track.times].filter((_, i) => track.values[3 * i] === 1),
    times,
  );
}

export async function checkClipEnd(document: ProjectDocument, before: string, after: string) {
  const prefix = 'b/root/head/face/';
  const animation = Object.values(document.animations)[0]!;
  assert.equal(animation.durationSeconds, 1.1);
  const channels = Object.values(animation.channels).filter((c) =>
    c.targetNodeId.startsWith(prefix),
  );
  assert.equal(channels.length, 3);
  for (const channel of channels) {
    assert.ok(
      channel.keys.every(
        (key, i) =>
          key.interpolation === 'step' &&
          (!i || channel.keys[i - 1]!.timeSeconds < key.timeSeconds),
      ),
    );
    const last = channel.keys.at(-1)!;
    assert.equal(last.timeSeconds, animation.durationSeconds);
    assert.equal(last.value[0], Number(channel.targetNodeId === prefix + after));
  }
  const [clip] = exported(await compileModelGlbBytes(document));
  const tracks = clip!.tracks.filter((t) => t.id?.startsWith(prefix));
  assert.equal(tracks.length, 3);
  const end = Math.fround(animation.durationSeconds);
  for (const track of tracks) {
    assert.equal(track.path, 'scale');
    assert.equal(track.mode, 'STEP');
    assert.ok(track.times.every((t, i) => !i || track.times[i - 1]! < t));
    assert.equal(track.times.at(-1), end);
  }
  assert.equal(sample(tracks, 1.099), prefix + before);
  assert.equal(sample(tracks, end), prefix + after);
}

export async function checkSharedSweep(document: ProjectDocument) {
  checkMovingPanels(document);
  const [clip] = exported(await compileModelGlbBytes(document));
  for (const [side, rest] of [
    ['left', 'amber'],
    ['right', 'azure'],
  ] as const) {
    const prefix = `b/root/head/${side}/eyes/`;
    const tracks = clip!.tracks.filter((t) => t.id?.startsWith(prefix));
    assert.equal(tracks.length, 3, JSON.stringify(clip));
    for (const track of tracks) {
      assert.equal(track.mode, 'STEP');
      assert.ok(track.times.every((t, i) => !i || track.times[i - 1]! < t));
    }
    const pose = (t: number) => sample(tracks, Math.fround(t)).slice(prefix.length);
    assert.deepEqual([0, 0.11, 0.13, 0.16, 0.18].map(pose), [
      rest,
      'screech',
      'blink',
      'screech',
      rest,
    ]);
    assert.deepEqual([0.69, 0.7, 0.71].map(pose), ['screech', 'blink', 'blink']);
  }
}

// Translate the head one glTF unit per second so every switch has a moving parent.
function checkMovingPanels(document: ProjectDocument) {
  const clip = Object.values(document.animations)[0]!;
  const channels = Object.values(clip.channels).filter((c) => c.property === 'scale');
  const move = {
    id: 'move',
    targetNodeId: Object.values(clip.channels).find((c) => c.property === 'rotation')!.targetNodeId,
    property: 'position' as const,
    keys: [0, 2].map((t) => ({
      id: String(t),
      timeSeconds: t,
      value: [16 * t, 0, 0] as const,
      interpolation: 'linear' as const,
    })),
  };
  const animated = {
    ...clip,
    channels: Object.fromEntries([...channels, move].map((c) => [c.id, c])),
  };
  const bat = bakeModelCrowdBat({ ...document, animations: { [clip.id]: animated } }, undefined, {
    force: true,
    fps: 10,
  });
  assert.ok(bat);
  // Full visible-tree reference, including static ancestors and the switch directory.
  assert.equal(
    sha256ByteDigest(bat.binary),
    'sha256:382fa28106ba9be67363136d5a361f4f9bf943890e3103e3aa15e7d93b08bfef',
  );
  verifyPanelFrames(bat, move.targetNodeId);
  for (const count of [128, 256]) {
    const nodes = { ...document.scene.nodes };
    const scales = channels.flatMap((channel) => {
      const node = nodes[channel.targetNodeId]!;
      if (expressionVariantName(node) !== 'blink') return [];
      return Array.from({ length: count }, (_, i) => {
        const id = node.id.slice(0, node.id.lastIndexOf('/') + 1) + String(i).padStart(3, '0');
        nodes[id] = { ...node, id };
        const keys = [0, 0.02].map((timeSeconds, k) => {
          const v = Number(i === count - 1 - k);
          return { ...channel.keys[0]!, timeSeconds, value: [v, v, v] as const };
        });
        return { ...channel, id, targetNodeId: id, keys };
      });
    });
    const reverse = {
      ...clip,
      channels: Object.fromEntries([...scales, move].map((c) => [c.id, c])),
    };
    const scaled = bakeModelCrowdBat(
      { ...document, scene: { ...document.scene, nodes }, animations: { [clip.id]: reverse } },
      undefined,
      { force: true, fps: 50 },
    );
    assert.ok(scaled);
    verifyPanelFrames(scaled, move.targetNodeId, count);
  }
}

function verifyPanelFrames(
  bat: NonNullable<ReturnType<typeof bakeModelCrowdBat>>,
  headId: string,
  count = 3,
) {
  const { width, height } = bat.metadata;
  const view = new DataView(bat.binary.buffer);
  let reads = 0;
  const texel = (address: number) => {
    reads++;
    return [0, 2, 4, 6].map((offset) =>
      float16ToFloat32(view.getUint16(address * 8 + offset, true)),
    );
  };
  const row = (bone: number, frame: number) => texel(frame * width + bone * 3);
  const head = bat.jointIds.indexOf(headId);
  assert.ok(head >= 0, JSON.stringify([headId, bat.jointIds]));
  const sampleX = (bone: number, frame: number, f: number) => {
    reads = 0;
    const a = row(bone, frame);
    if (!a[0]) return [0, 0];
    let b = row(bone, frame + 1);
    if (!b[0]) {
      const [x, y, marker, w] = row(bone, height - 1);
      assert.equal(marker, -2);
      const [lo, hi, active] = texel(x! * 256 + y! * 65536 + w! * 16777216 + frame + 1);
      assert.equal(active, 1);
      const next = lo! * 256 + hi! * 65536;
      b = row(next, frame + 1);
      assert.equal(reads, 5);
      if (count > 3) assert.equal(next, bone - 1);
      assert.notEqual(next, bone);
      assert.equal(
        bat.jointIds[next]!.split('/').slice(0, -1).join('/'),
        bat.jointIds[bone]!.split('/').slice(0, -1).join('/'),
      );
    }
    assert.equal(b[0], 1);
    return [0.25, 0.375].map((x) => (a[0]! * x + a[3]!) * (1 - f) + (b[0]! * x + b[3]!) * f);
  };
  for (const side of ['left', 'right']) {
    const bones = bat.jointIds.flatMap((id, i) =>
      id.startsWith(`b/root/head/${side}/eyes/`) ? [i] : [],
    );
    assert.equal(bones.length, count);
    for (const frame of count === 3 ? [1, 2, 3, 6, 7] : [0]) {
      for (const f of [0, 0.25, 0.5, 0.99]) {
        const visible = bones.map((b) => sampleX(b, frame, f)).filter(([a, b]) => a !== b);
        assert.equal(visible.length, 1);
        const [left, right] = visible[0]!;
        const skull = sampleX(head, frame, f)[0]! - 0.25;
        assert.ok(Math.abs(skull - (frame + f) / bat.metadata.fps) < 0.001);
        assert.ok(Math.abs(right! - left! - 0.125) < 0.001);
        assert.ok(Math.abs(left! - skull - 0.25) < 0.001);
      }
    }
  }
}
