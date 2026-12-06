import * as THREE from 'three';

/**
 * Horizontal section cut for structures: eases a clipping plane down through the model so its
 * interior floors show. Only the model's own materials clip; sky, ground and backdrop stay whole.
 */
export const createSectionCut = (renderer) => {
  const plane = new THREE.Plane(new THREE.Vector3(0, -1, 0), Infinity);
  let bounds = null;
  let target = 1;
  let current = 1;

  const apply = () => {
    plane.constant =
      bounds && current < 0.999 ? bounds.min.y + (bounds.max.y - bounds.min.y) * current : Infinity;
  };

  return {
    attach(model, box) {
      bounds = model && box ? box.clone() : null;
      target = 1;
      current = 1;
      apply();
      if (!model) return;
      renderer.localClippingEnabled = true;
      model.traverse((obj) => {
        if (!obj.isMesh) return;
        for (const mat of Array.isArray(obj.material) ? obj.material : [obj.material]) {
          if (mat) mat.clippingPlanes = [plane];
        }
      });
    },
    /** Ratio of the model's height to keep (0..1); null restores the full model. */
    set(ratio) {
      target = ratio == null ? 1 : Math.min(1, Math.max(0, ratio));
    },
    update(delta) {
      if (current === target) return;
      current += (target - current) * Math.min(1, delta * 4);
      if (Math.abs(target - current) < 1e-3) current = target;
      apply();
    },
    getCurrent: () => current,
  };
};
