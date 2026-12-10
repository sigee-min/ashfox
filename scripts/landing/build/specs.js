'use strict';

// Shared presentation for the catalog summaries and the Studio inspector.
const formatByteSize = (byteLength) => {
  if (!Number.isSafeInteger(byteLength) || byteLength <= 0) return '—';
  if (byteLength < 1024) return `${byteLength} B`;
  if (byteLength < 1024 * 1024) return `${Math.round(byteLength / 1024)} KB`;
  return `${(byteLength / (1024 * 1024)).toFixed(1)} MB`;
};

const formatGlbSpecs = (entry, meta) => {
  const trisEn = meta.triangles.toLocaleString('en-US');
  const trisKo = meta.triangles.toLocaleString('ko-KR');
  const size = formatByteSize(meta.byteLength);
  if (entry.domain === 'world') {
    const dim = meta.worldSize ? `${meta.worldSize}×${meta.worldSize}m · ` : '';
    const chunksEn = meta.chunks ? `${meta.chunks} chunks · ` : '';
    const chunksKo = meta.chunks ? `${meta.chunks}청크 · ` : '';
    return {
      en: `World · ${dim}${chunksEn}${trisEn} tris · ${size}`,
      ko: `월드 · ${dim}${chunksKo}${trisKo} 트라이앵글 · ${size}`,
    };
  }
  if (entry.domain === 'structure') {
    return {
      en: `Structure · ${trisEn} tris · ${size}`,
      ko: `구조물 · ${trisKo} 트라이앵글 · ${size}`,
    };
  }
  if (entry.domain === 'vfx') {
    const animEn = meta.clips.length > 0 ? 'animated' : 'static';
    const animKo = meta.clips.length > 0 ? '애니메이션' : '정적';
    return {
      en: `VFX · ${trisEn} tris · ${animEn} · ${size}`,
      ko: `VFX · ${trisKo} 트라이앵글 · ${animKo} · ${size}`,
    };
  }
  const clipCount = meta.clips.length;
  return {
    en:
      clipCount > 0
        ? `GLB · ${trisEn} tris · ${clipCount} clips · ${size}`
        : `GLB · ${trisEn} tris · static prop · ${size}`,
    ko:
      clipCount > 0
        ? `GLB · ${trisKo} 트라이앵글 · ${clipCount}개 동작 · ${size}`
        : `GLB · ${trisKo} 트라이앵글 · 스태틱 프롭 · ${size}`,
  };
};

const formatPngSpecs = (entry, meta) => {
  const dims = `${meta.width}x${meta.height} PNG`;
  if (entry.domain === 'tile') {
    return { en: `${dims} · 3x3 seamless`, ko: `${dims} · 3x3 심리스 타일` };
  }
  if (meta.spriteProfile === 'ui_9slice' && meta.nineSlice) {
    const inset = meta.nineSlice.top;
    return {
      en: `${dims} · 9-slice (${inset}px)`,
      ko: `${dims} · 9-슬라이스 (${inset}px)`,
    };
  }
  if (meta.spriteProfile === 'crosshair') {
    return { en: `${dims} · crosshair reticle`, ko: `${dims} · 조준선 레티클` };
  }
  return { en: `${dims} · OKLCH · sel-out`, ko: `${dims} · OKLCH · sel-out` };
};

const formatSoundSpecs = (meta) => {
  const rateKhz = `${Math.round(meta.sampleRate / 1000)}kHz`;
  const chEn = meta.channels === 2 ? 'Stereo' : 'Mono';
  const chKo = meta.channels === 2 ? '스테레오' : '모노';
  const loopEn = meta.loop ? ' · loop' : '';
  const loopKo = meta.loop ? ' · 루프' : '';
  return {
    en: `${rateKhz} ${chEn} WAV · ${meta.durationSec.toFixed(2)}s${loopEn}`,
    ko: `${rateKhz} ${chKo} WAV · ${meta.durationSec.toFixed(2)}초${loopKo}`,
  };
};

module.exports = {
  formatByteSize,
  formatGlbSpecs,
  formatPngSpecs,
  formatSoundSpecs,
};
