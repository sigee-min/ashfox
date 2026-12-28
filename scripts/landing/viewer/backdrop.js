import { mountWorldBackdrop } from '@ashfox/render-core';

export const mountBackdrop = (host, src, options = {}) => {
  const swaySeconds = options.swaySeconds ?? 70;
  const swayRange = options.swayRange ?? 0.18;
  const distance = options.distance ?? 0.3;
  const elevation = options.elevation ?? 0.5;
  const baseAzimuth = options.azimuth ?? 2.3;
  let elapsed = 0;
  const headerPx =
    typeof window !== 'undefined' && typeof getComputedStyle === 'function'
      ? Math.max(
          0,
          Math.round(
            parseFloat(
              getComputedStyle(document.documentElement).getPropertyValue('--header-height'),
            ) || 0,
          ),
        )
      : 0;
  return mountWorldBackdrop(host, src, {
    visibilityRootMargin: headerPx > 0 ? `-${headerPx}px 0px 0px 0px` : undefined,
    visibilityThreshold: 0.05,
    onReady: (ready) => {
      if (ready) {
        host.dataset.ready = 'true';
        delete host.dataset.failed;
      } else delete host.dataset.ready;
    },
    onError: () => {
      host.dataset.failed = 'true';
    },
    place(camera, target, size, delta) {
      elapsed += delta;
      const azimuth = baseAzimuth + Math.sin((elapsed * Math.PI * 2) / swaySeconds) * swayRange;
      const r = size * distance;
      const horiz = r * Math.cos(elevation);
      camera.position.set(
        Math.sin(azimuth) * horiz,
        target.y + r * Math.sin(elevation),
        Math.cos(azimuth) * horiz,
      );
      camera.lookAt(target);
    },
  });
};
