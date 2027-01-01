import * as THREE from 'three';

class CanopyVisibilityOwner {
  private readonly byRoot = new Map<THREE.Object3D, Map<THREE.Mesh, boolean>>();
  private suppressed = false;

  private restore(entries: ReadonlyMap<THREE.Mesh, boolean> | undefined): void {
    if (!this.suppressed || !entries) return;
    for (const [mesh, visible] of entries) mesh.visible = visible;
  }

  sync(root: THREE.Object3D, meshes: readonly THREE.Mesh[]): void {
    const prev = this.byRoot.get(root);
    if (!meshes.length) {
      this.restore(prev);
      this.byRoot.delete(root);
      return;
    }
    const next = new Map<THREE.Mesh, boolean>();
    for (const mesh of meshes) {
      if (next.has(mesh)) continue;
      next.set(mesh, prev?.get(mesh) ?? mesh.visible);
      if (this.suppressed) mesh.visible = false;
    }
    if (prev && this.suppressed) {
      for (const [mesh, visible] of prev) {
        if (!next.has(mesh)) mesh.visible = visible;
      }
    }
    this.byRoot.set(root, next);
  }

  setSuppressed(next: boolean): void {
    if (this.suppressed === next) return;
    this.suppressed = next;
    for (const entries of this.byRoot.values()) {
      for (const [mesh, visible] of entries) mesh.visible = next ? false : visible;
    }
  }

  release(root: THREE.Object3D): void {
    this.restore(this.byRoot.get(root));
    this.byRoot.delete(root);
  }

  clear(): void {
    for (const entries of this.byRoot.values()) this.restore(entries);
    this.byRoot.clear();
    this.suppressed = false;
  }
}

function isDedicatedCanopyMesh(mesh: THREE.Mesh): boolean {
  for (let cur: THREE.Object3D | null = mesh; cur; cur = cur.parent) {
    if ((cur.userData as { ashfoxRole?: unknown } | undefined)?.ashfoxRole === 'canopy_mist') {
      return true;
    }
  }
  return false;
}

function bindCanopyMesh(mesh: THREE.Mesh): boolean {
  if (!isDedicatedCanopyMesh(mesh)) return false;
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  for (const mat of mats) {
    if (!mat) continue;
    mat.transparent = true;
    mat.depthWrite = false;
    mat.side = THREE.DoubleSide;
  }
  return true;
}

export { CanopyVisibilityOwner, bindCanopyMesh };
