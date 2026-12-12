import * as THREE from 'three';
import { type AshfoxTemplate, type AshfoxTemplateCache } from './assets';
import { resolveRelUrl } from './helpers';
import { createSoundService } from './soundPool';
import type {
  AshfoxManifest,
  AshfoxManifestAsset,
  AshfoxRuntimeDiagnostic,
  AshfoxRuntimeOptions,
  AshfoxRuntimeStats,
  AshfoxVfxHandle,
} from './types';

interface VfxInstance {
  root: THREE.Object3D;
  mixer: THREE.AnimationMixer;
  action: THREE.AnimationAction | null;
  elapsed: number;
  duration: number;
  loop: boolean;
  stopped: boolean;
  owner: object | null;
  id: string;
  generation: number;
  template: AshfoxTemplate;
}

function reportDiagnostic(opts: AshfoxRuntimeOptions, diagnostic: AshfoxRuntimeDiagnostic): void {
  if (opts.onDiagnostic) opts.onDiagnostic(diagnostic);
  else {
    queueMicrotask(() => {
      throw new Error(`[ashfox] ${diagnostic.code}: ${diagnostic.message}`);
    });
  }
}

function createVfxService(
  opts: AshfoxRuntimeOptions,
  getManifest: () => Promise<AshfoxManifest>,
  templates: AshfoxTemplateCache,
) {
  const vfxPool = new Map<string, VfxInstance[]>();
  const activeVfx: VfxInstance[] = [];
  let disposed = false;
  let generation = 0;
  const releaseVfxInst = (inst: VfxInstance): void => {
    inst.mixer.stopAllAction();
    templates.release(inst.template);
  };
  const resolveVfx = (manifest: AshfoxManifest, id: string): AshfoxManifestAsset | undefined => {
    const asset = manifest.assets.find((a) => a.id === id || a.id === `vfx.${id}`);
    if (!asset || asset.kind !== 'vfx' || !asset.model) {
      reportDiagnostic(opts, {
        code: 'vfx.unresolved',
        assetId: id,
        message: `VFX "${id}" has no kind:"vfx" manifest entry with a model`,
      });
      return undefined;
    }
    if (
      (asset.loop !== 'once' && asset.loop !== 'loop') ||
      !(typeof asset.durationSeconds === 'number' && asset.durationSeconds > 0)
    ) {
      reportDiagnostic(opts, {
        code: 'vfx.timing',
        assetId: asset.id,
        message: `VFX "${asset.id}" manifest entry lacks loop or durationSeconds`,
      });
      return undefined;
    }
    return asset;
  };
  const createInstance = async (
    id: string,
    asset: AshfoxManifestAsset,
    baseUrl: string | undefined,
  ): Promise<VfxInstance> => {
    const gen = generation;
    const { template, root } = await templates.instantiate(resolveRelUrl(asset.model!, baseUrl));
    const mixer = new THREE.AnimationMixer(root);
    const clip = template.animations[0];
    const loop = asset.loop === 'loop';
    const action = clip ? mixer.clipAction(clip) : null;
    if (action) {
      action.setLoop(loop ? THREE.LoopRepeat : THREE.LoopOnce, Infinity);
      action.clampWhenFinished = !loop;
    }
    return {
      root,
      mixer,
      action,
      elapsed: 0,
      duration: asset.durationSeconds!,
      loop,
      stopped: false,
      owner: null,
      id,
      generation: gen,
      template,
    };
  };
  const retire = (index: number): void => {
    const inst = activeVfx[index]!;
    inst.root.visible = false;
    inst.root.removeFromParent();
    const last = activeVfx.pop()!;
    if (last !== inst) activeVfx[index] = last;
    if (inst.generation !== generation) {
      releaseVfxInst(inst);
      return;
    }
    inst.action?.stop();
    let bucket = vfxPool.get(inst.id);
    if (!bucket) {
      bucket = [];
      vfxPool.set(inst.id, bucket);
    }
    bucket.push(inst);
  };
  const spawnVfx = async (
    id: string,
    anchor: THREE.Object3D,
    owner: object | null = null,
  ): Promise<AshfoxVfxHandle | null> => {
    try {
      const manifest = await getManifest();
      const asset = resolveVfx(manifest, id);
      if (!asset) return null;
      const inst =
        vfxPool.get(id)?.pop() ??
        (await createInstance(id, asset, manifest.baseUrl ?? opts.manifestUrl));
      if (disposed) {
        releaseVfxInst(inst);
        return null;
      }
      inst.elapsed = 0;
      inst.stopped = false;
      inst.owner = owner;
      inst.action?.reset().play();
      inst.mixer.update(0);
      inst.root.visible = true;
      anchor.add(inst.root);
      activeVfx.push(inst);
      opts.onVfxSpawn?.({ id, anchor: anchor.name, object: inst.root, loop: inst.loop });
      return {
        id,
        object: inst.root,
        loop: inst.loop,
        stop: () => {
          inst.stopped = true;
        },
      };
    } catch (err) {
      if (!disposed) {
        reportDiagnostic(opts, {
          code: 'vfx.load_failed',
          assetId: id,
          message: `VFX "${id}" failed to load: ${String(err)}`,
        });
      }
      return null;
    }
  };
  return {
    spawnVfx,
    updateVfx: (dt: number): void => {
      for (let i = activeVfx.length - 1; i >= 0; i -= 1) {
        const inst = activeVfx[i]!;
        inst.elapsed += dt;
        if (inst.stopped || (!inst.loop && inst.elapsed >= inst.duration)) {
          retire(i);
          continue;
        }
        inst.mixer.update(dt);
      }
    },
    retireOwner: (owner: object): void => {
      for (const inst of activeVfx) if (inst.owner === owner) inst.stopped = true;
    },
    invalidate: (): void => {
      generation += 1;
      for (const bucket of vfxPool.values()) for (const inst of bucket) releaseVfxInst(inst);
      vfxPool.clear();
    },
    dispose: (): void => {
      disposed = true;
      for (const inst of activeVfx) {
        inst.root.removeFromParent();
        releaseVfxInst(inst);
      }
      for (const bucket of vfxPool.values()) for (const inst of bucket) releaseVfxInst(inst);
      activeVfx.length = 0;
      vfxPool.clear();
    },
    stats: () => {
      let pooled = 0;
      for (const bucket of vfxPool.values()) pooled += bucket.length;
      return { active: activeVfx.length, pooled };
    },
  };
}

type SoundService = ReturnType<typeof createSoundService>;
type VfxService = ReturnType<typeof createVfxService>;
export type AshfoxServices = {
  templates: AshfoxTemplateCache;
  spawnVfx: VfxService['spawnVfx'];
  updateVfx: VfxService['updateVfx'];
  retireVfx: VfxService['retireOwner'];
  ambience: SoundService['ambience'];
  playSound: SoundService['play'];
  retireSounds: SoundService['retire'];
  invalidateSounds: SoundService['invalidate'];
  invalidateVfx: VfxService['invalidate'];
  dispose: () => void;
  stats: () => AshfoxRuntimeStats;
};
export function createServices(
  opts: AshfoxRuntimeOptions,
  getManifest: () => Promise<AshfoxManifest>,
  templates: AshfoxTemplateCache,
  fetchFn: typeof fetch | undefined,
): AshfoxServices {
  const vfx = createVfxService(opts, getManifest, templates);
  const sound = createSoundService(opts, getManifest, fetchFn);
  return {
    templates,
    spawnVfx: vfx.spawnVfx,
    updateVfx: vfx.updateVfx,
    retireVfx: vfx.retireOwner,
    ambience: sound.ambience,
    playSound: sound.play,
    retireSounds: sound.retire,
    invalidateSounds: sound.invalidate,
    invalidateVfx: vfx.invalidate,
    dispose: (): void => {
      vfx.dispose();
      sound.dispose();
      templates.dispose();
    },
    stats: (): AshfoxRuntimeStats => ({
      templates: templates.size(),
      sounds: sound.stats(),
      vfx: vfx.stats(),
    }),
  };
}
