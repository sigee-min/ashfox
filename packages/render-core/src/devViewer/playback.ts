import type { ProjectDocument } from '@ashfox/engine-core';
import { resolveBuildReviewClip } from '../capture/buildReviewClip';
import type { GlbModelHandle } from '../glbModel';
import type { VfxGlbHandle, VfxObservationPayload } from '../glbVfx';
import type { DevSoundPreview, ViewerContext } from './contract';
import { el, renderWaveCanvas } from './dom';

const ONE_SHOT_REST_SECONDS = 0.5;

/** Timeline time for a clip of `duration`: loops wrap; one-shots play, hold briefly, then restart. */
const timelineSeconds = (seconds: number, duration: number, loops: boolean): number => {
  if (duration <= 0) return 0;
  if (loops) return seconds % duration;
  return Math.min(duration, seconds % (duration + ONE_SHOT_REST_SECONDS));
};

const clipOption = (value: string, label: string, selected: boolean): HTMLOptionElement => {
  const option = el('option', label);
  option.value = value;
  option.selected = selected;
  return option;
};

/**
 * Plays authored clips through the canonical `.glb` `THREE.AnimationMixer` path. The canonical
 * review clip starts selected when it exists; otherwise the rest pose shows until chosen.
 */
export const mountClipPlayback = (
  ctx: ViewerContext,
  doc: ProjectDocument,
  model: GlbModelHandle,
): void => {
  const clips = Object.values(doc.animations);
  ctx.dom.playback.replaceChildren();
  if (clips.length === 0) return;
  let clipId: string | null = resolveBuildReviewClip(doc)?.id ?? null;
  let origin = performance.now() / 1000;
  const select = el('select');
  select.append(clipOption('', 'rest pose', clipId === null));
  for (const clip of clips) select.append(clipOption(clip.id, clip.name, clip.id === clipId));
  select.onchange = () => {
    clipId = select.value || null;
    origin = performance.now() / 1000;
  };
  ctx.dom.playback.append(el('div', 'Clip'), select);
  ctx.tick = (seconds) => {
    const clip = clipId ? doc.animations[clipId] : undefined;
    const time = clip
      ? timelineSeconds(seconds - origin, clip.durationSeconds, clip.loop === 'loop')
      : 0;
    model.poseAt(clip?.id ?? null, time);
  };
};

/** Attaches a loaded VFX `.glb` handle's timeline callback to `ctx.tick`. */
export const attachVfxPlayback = (
  ctx: ViewerContext,
  vfx: VfxObservationPayload,
  handle: VfxGlbHandle,
): void => {
  handle.poseAt(0);
  const origin = performance.now() / 1000;
  ctx.tick = (seconds) =>
    handle.poseAt(timelineSeconds(seconds - origin, vfx.durationSeconds, vfx.loop === 'loop'));
};

/** Builds the sound overlay and a disposer for the media it owns. */
export const createSoundPreviews = (
  sounds: readonly DevSoundPreview[],
): { readonly element: HTMLDivElement; readonly dispose: () => void } => {
  const list = el('div', undefined, {
    display: 'flex',
    flexDirection: 'column',
    gap: '12px',
    alignItems: 'center',
    width: '90%',
  });
  const media: HTMLAudioElement[] = [];
  for (const sound of sounds) {
    const canvas = renderWaveCanvas(sound.wave);
    const audio = el('audio');
    audio.controls = true;
    audio.src = `data:audio/wav;base64,${sound.wav}`;
    list.append(el('div', sound.label), canvas, audio);
    media.push(audio);
  }
  return {
    element: list,
    dispose: () => {
      for (const audio of media) {
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
      }
    },
  };
};
