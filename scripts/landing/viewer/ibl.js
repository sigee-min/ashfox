import { glbLook } from '../../../packages/render-core/src/viewportEnvironment.ts';

// The landing build resolves the two std defaults once, outside the browser.
export const landingLook = (gltf, domain) =>
  glbLook(gltf) ?? (domain === 'vfx' ? ASHFOX_VFX_LOOK : ASHFOX_DEFAULT_LOOK);
