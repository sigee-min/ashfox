import * as THREE from 'three';
import { alignWeaponGripToMount, applyEquippedOffhandIk, indexActorBones } from './armIk';
import {
  AshfoxEquipError,
  alignEquipNodeToMount,
  isArmorEquippedEntry,
  readAshfoxArmorMeta,
  readAshfoxRigMeta,
  validateEquipBinding,
} from './armor';
import type { AshfoxInstance } from './assets';
import { applyAshfoxLoop, isAshfoxLoopClip } from './glbPrepare';
import {
  CAM_SCRATCH,
  animLodInterval,
  buildLodGroup,
  collectAnchors,
  createGenerationTracker,
  holdPosedLod,
  matchHitZone,
  resolveRelUrl,
  resolveSocketMount,
  resolveWorldPos,
} from './helpers';
import type {
  AshfoxActor,
  AshfoxActorLifecycleState,
  AshfoxCueCallback,
  AshfoxCueEvent,
  AshfoxCueRecord,
  AshfoxDamageStateKind,
  AshfoxDeathOptions,
  AshfoxHooksDoc,
  AshfoxManifest,
  AshfoxManifestAsset,
  AshfoxRigMeta,
} from './types';
import type { AshfoxServices } from './vfx';

const ASHFOX_DEATH_CLIP_RE =
  /(?:^|[_-])(?:death|die|dying|collapse|fall_dead|topple|slump)(?:$|[_-])/i;

interface AshfoxActorContext {
  readonly services: AshfoxServices;
  readonly getManifest: () => Promise<AshfoxManifest>;
  readonly baseUrl: string | undefined;
  readonly spawnChild: (assetId: string) => Promise<AshfoxActor>;
  readonly onDispose: () => void;
}

export function createActorInstance(
  id: string,
  instance: AshfoxInstance,
  asset: AshfoxManifestAsset,
  hooks: AshfoxHooksDoc | undefined,
  ctx: AshfoxActorContext,
): AshfoxActor {
  const { services, getManifest, baseUrl, spawnChild, onDispose } = ctx;
  const root = instance.root;
  const soundOwner = {};
  let lod = buildLodGroup(root);
  let anchors = collectAnchors(root, hooks);
  let hostRig: AshfoxRigMeta | undefined = readAshfoxRigMeta(root, asset.rig);
  let mixer = new THREE.AnimationMixer(root);
  const listeners = new Map<string, Set<AshfoxCueCallback>>();
  const equipped = new Map<string, AshfoxActor>();
  const equipGen = createGenerationTracker();
  const damageGen = createGenerationTracker();
  let armorUnequipSeq = 0;
  let currentDamageState: AshfoxDamageStateKind =
    hooks?.damageState?.state ?? asset.damageState?.state ?? 'intact';
  let activeAssetId = id;
  let activeTemplate = instance.template;
  let activeClips = activeTemplate.animations;
  let actorDisposed = false;
  let lifecycle: AshfoxActorLifecycleState = 'alive';
  let deathOpts: AshfoxDeathOptions | undefined;
  let deathTimer = 0;
  let deathBaseY = 0;
  let despawnDone = false;
  const vPos = new THREE.Vector3();
  const vDir = new THREE.Vector3();
  let activeAction: THREE.AnimationAction | null = null;
  let activeClip: THREE.AnimationClip | null = null;
  let activeCues: readonly AshfoxCueRecord[] = [];
  let clipTime = 0;
  let firstTick = true;
  let timeScale = 1;
  let isLoop = false;
  let pendingAnimDt = 0;
  let animFrame = 0;

  const emitCue = (cue: AshfoxCueRecord): void => {
    const anchorObj =
      (cue.anchor && Object.hasOwn(anchors, cue.anchor) ? anchors[cue.anchor] : undefined) ?? root;
    if (cue.kind === 'vfx') {
      void services.spawnVfx(cue.name, anchorObj, soundOwner);
      return;
    }
    if (cue.kind === 'sound') {
      void services.playSound(cue.name, anchorObj, soundOwner);
      return;
    }
    anchorObj.updateWorldMatrix(true, false);
    anchorObj.getWorldPosition(vPos);
    anchorObj.getWorldDirection(vDir);
    const ev: AshfoxCueEvent = {
      name: cue.name,
      kind: cue.kind,
      time: cue.time,
      anchor: cue.anchor,
      worldPosition: [vPos.x, vPos.y, vPos.z],
      worldDirection: [vDir.x, vDir.y, vDir.z],
      data: cue.payload ?? {},
    };
    for (const cb of listeners.get(cue.name) ?? []) cb(ev);
    for (const cb of listeners.get('*') ?? []) cb(ev);
  };

  const fireWindow = (from: number, to: number, inclusive: boolean): void => {
    for (const cue of activeCues) {
      if ((inclusive ? cue.time >= from : cue.time > from) && cue.time <= to) emitCue(cue);
    }
  };

  const startClip = (
    clip: THREE.AnimationClip,
    loop: boolean,
    scale = 1,
  ): THREE.AnimationAction => {
    activeAction?.stop();
    activeClip = clip;
    const rawCues =
      (clip.userData as { ashfoxCues?: AshfoxCueRecord[] } | undefined)?.ashfoxCues ?? [];
    activeCues = [...rawCues].sort((a, b) => a.time - b.time);
    isLoop = loop;
    timeScale = scale;
    clipTime = 0;
    firstTick = true;
    pendingAnimDt = 0;
    animFrame = 0;
    activeAction = mixer.clipAction(clip);
    applyAshfoxLoop(activeAction, isLoop);
    activeAction.reset().play();
    holdPosedLod(lod, !isLoop);
    return activeAction;
  };

  const enterDead = (): void => {
    lifecycle = 'dead';
    deathTimer = 0;
    pendingAnimDt = 0;
    holdPosedLod(lod, true);
  };

  const assertNotDisposed = (socket: string): void => {
    if (actorDisposed) {
      throw new AshfoxEquipError('equip.disposed', `Cannot equip onto disposed actor "${id}".`, {
        socket,
        hostRig: hostRig?.contract,
      });
    }
  };

  const commitEquippedChild = (
    socket: string,
    mount: THREE.Object3D,
    child: AshfoxActor | null,
  ): void => {
    const prev = equipped.get(socket);
    if (prev) {
      prev.dispose();
      equipped.delete(socket);
    }
    if (!child) return;
    mount.add(child.root);
    alignWeaponGripToMount(child);
    equipped.set(socket, child);
  };

  const unequipSocket = (socket: string): void => {
    equipGen.invalidate(socket);
    const prev = equipped.get(socket);
    if (!prev) return;
    prev.dispose();
    equipped.delete(socket);
    applyEquippedOffhandIk(root, anchors, indexActorBones(root), equipped);
  };

  const disposeStaged = (staged: readonly { readonly child: AshfoxActor | null }[]): void => {
    for (const item of staged) item.child?.dispose();
  };

  const toggleDamageVisibility = (nextState: AshfoxDamageStateKind): void => {
    root.traverse((obj) => {
      const m = /^(?:damage_|.+_)(intact|damaged|destroyed)$/.exec(obj.name);
      if (m) obj.visible = m[1] === nextState;
    });
  };

  const disposeClonedSkeletons = (target: THREE.Object3D): void => {
    target.traverse((obj) => {
      if ((obj as THREE.SkinnedMesh).isSkinnedMesh) (obj as THREE.SkinnedMesh).skeleton?.dispose();
    });
  };
  const commitDamageTemplate = (
    next: AshfoxInstance,
    target: AshfoxManifestAsset,
    nextAnchors: Record<string, THREE.Object3D>,
  ): void => {
    const saved = [...equipped.entries()];
    for (const [, ch] of saved) ch.root.removeFromParent();
    for (const ch of [...root.children]) {
      disposeClonedSkeletons(ch);
      root.remove(ch);
    }
    for (const ch of [...next.root.children]) root.add(ch);
    services.templates.release(activeTemplate);
    activeAssetId = target.id;
    activeTemplate = next.template;
    hostRig = readAshfoxRigMeta(next.root, target.rig ?? hostRig);
    mixer.stopAllAction();
    activeClips = activeTemplate.animations;
    mixer = new THREE.AnimationMixer(root);
    pendingAnimDt = 0;
    animFrame = 0;
    lod = buildLodGroup(root);
    holdPosedLod(
      lod,
      lifecycle === 'dying' || lifecycle === 'dead' || (activeClip !== null && !isLoop),
    );
    anchors = nextAnchors;
    for (const [s, ch] of saved) {
      const survivingMount = Object.hasOwn(anchors, s) ? anchors[s] : undefined;
      if (survivingMount) {
        survivingMount.add(ch.root);
        alignEquipNodeToMount(ch.root, ch.anchors);
      } else {
        ch.dispose();
        equipped.delete(s);
      }
    }
    if (equipped.size > 0) applyEquippedOffhandIk(root, anchors, indexActorBones(root), equipped);
  };

  const colliders = hooks?.colliders ?? asset.colliders;
  const actor: AshfoxActor = {
    id,
    root,
    get anchors() {
      return anchors;
    },
    get rig() {
      return hostRig;
    },
    get armor() {
      return readAshfoxArmorMeta(root, asset.armor);
    },
    hooks,
    colliders,
    get lod() {
      return lod;
    },
    get damageState() {
      return currentDamageState;
    },
    get lifecycleState() {
      return lifecycle;
    },
    get isDead() {
      return lifecycle !== 'alive';
    },
    getAnchor: (name) => (Object.hasOwn(anchors, name) ? anchors[name] : undefined),
    getHitZone: (collider) =>
      lifecycle === 'alive' ? matchHitZone(root, colliders?.hitzones, collider) : undefined,
    async setDamageState(nextState) {
      if (actorDisposed) return;
      const gen = damageGen.next('state');
      const meta = hooks?.damageState ?? asset.damageState;
      const manifest = await getManifest();
      if (actorDisposed || !damageGen.isCurrent('state', gen)) return;
      const baseId = meta?.baseId ?? id.replace(/_(intact|damaged|destroyed)$/, '');
      const variantId = meta?.variants?.[nextState];
      const target = manifest.assets.find(
        (a) =>
          a.id === variantId ||
          (a.damageState?.baseId === baseId && a.damageState?.state === nextState) ||
          a.id === `${baseId}_${nextState}`,
      );
      const targetMeta = target?.damageState ?? (meta?.state === nextState ? meta : undefined);
      if (target?.model && target.id !== activeAssetId) {
        const next = await services.templates.instantiate(resolveRelUrl(target.model, baseUrl));
        if (actorDisposed || !damageGen.isCurrent('state', gen)) {
          services.templates.release(next.template);
          return;
        }
        let nextAnchors: Record<string, THREE.Object3D>;
        try {
          nextAnchors = collectAnchors(next.root, hooks);
        } catch (err) {
          services.templates.release(next.template);
          throw err;
        }
        commitDamageTemplate(next, target, nextAnchors);
      }
      currentDamageState = nextState;
      toggleDamageVisibility(nextState);
      if (nextState !== 'intact') {
        if (targetMeta?.breakVfx) void services.spawnVfx(targetMeta.breakVfx, root, soundOwner);
        if (targetMeta?.breakSound)
          void services.playSound(targetMeta.breakSound, root, soundOwner);
      }
      emitCue({
        kind: 'event',
        time: clipTime,
        name: 'damage_state',
        payload: { state: nextState },
      });
    },
    async equip(socket, assetId) {
      assertNotDisposed(socket);
      resolveSocketMount(anchors, socket);
      if (assetId === null) {
        unequipSocket(socket);
        return null;
      }
      const gen = equipGen.next(socket);
      const armorEpoch = armorUnequipSeq;
      const child = await spawnChild(assetId);
      try {
        assertNotDisposed(socket);
        if (!equipGen.isCurrent(socket, gen)) {
          child.dispose();
          return null;
        }
        const childArmor = readAshfoxArmorMeta(child.root, undefined, socket) ?? child.armor;
        if (
          armorEpoch !== armorUnequipSeq &&
          isArmorEquippedEntry(socket, child.root, childArmor)
        ) {
          child.dispose();
          return null;
        }
        const targetMount = validateEquipBinding(anchors, hostRig, socket, childArmor);
        commitEquippedChild(socket, targetMount, child);
      } catch (err) {
        child.dispose();
        throw err;
      }
      applyEquippedOffhandIk(root, anchors, indexActorBones(root), equipped);
      return child;
    },
    async equipArmorSet(pieces) {
      const entries = Object.entries(pieces);
      assertNotDisposed(entries[0]?.[0] ?? 'armor_set');
      for (const [socket] of entries) resolveSocketMount(anchors, socket);
      const tokens = new Map<string, number>();
      for (const [socket] of entries) tokens.set(socket, equipGen.next(socket));
      const armorEpoch = armorUnequipSeq;
      const isSetCurrent = (): boolean =>
        entries.every(([s]) => equipGen.isCurrent(s, tokens.get(s)!)) &&
        armorEpoch === armorUnequipSeq;
      const staged: { socket: string; child: AshfoxActor | null }[] = [];
      let committed: { socket: string; mount: THREE.Object3D; child: AshfoxActor | null }[];
      try {
        for (const [socket, assetId] of entries) {
          if (assetId === null) {
            staged.push({ socket, child: null });
            continue;
          }
          const child = await spawnChild(assetId);
          staged.push({ socket, child });
          assertNotDisposed(socket);
          if (!isSetCurrent()) {
            disposeStaged(staged);
            return {};
          }
          validateEquipBinding(
            anchors,
            hostRig,
            socket,
            readAshfoxArmorMeta(child.root, undefined, socket) ?? child.armor,
          );
        }
        assertNotDisposed(entries[0]?.[0] ?? 'armor_set');
        if (!isSetCurrent()) {
          disposeStaged(staged);
          return {};
        }
        committed = staged.map(({ socket, child }) => ({
          socket,
          mount: child
            ? validateEquipBinding(
                anchors,
                hostRig,
                socket,
                readAshfoxArmorMeta(child.root, undefined, socket) ?? child.armor,
              )
            : resolveSocketMount(anchors, socket),
          child,
        }));
      } catch (err) {
        disposeStaged(staged);
        throw err;
      }
      const result: Record<string, AshfoxActor | null> = {};
      for (const { socket, mount, child } of committed) {
        commitEquippedChild(socket, mount, child);
        result[socket] = child;
      }
      applyEquippedOffhandIk(root, anchors, indexActorBones(root), equipped);
      return result;
    },
    unequip(socket) {
      unequipSocket(socket);
    },
    unequipAllArmor() {
      armorUnequipSeq += 1;
      equipGen.invalidateMatching((s) => s.startsWith('armor_'));
      let removed = false;
      for (const [socket, child] of [...equipped.entries()]) {
        if (!isArmorEquippedEntry(socket, child.root, child.armor)) continue;
        equipGen.invalidate(socket);
        child.dispose();
        equipped.delete(socket);
        removed = true;
      }
      if (removed) applyEquippedOffhandIk(root, anchors, indexActorBones(root), equipped);
    },
    getEquippedArmor() {
      const out: Record<string, string> = {};
      for (const socket of [...equipped.keys()].sort()) {
        const child = equipped.get(socket)!;
        if (isArmorEquippedEntry(socket, child.root, child.armor)) out[socket] = child.id;
      }
      return out;
    },
    play(clipName, playOpts) {
      if (lifecycle !== 'alive') return null;
      const clip = activeClips.find((c) => c.name === clipName);
      if (!clip) return null;
      return startClip(clip, playOpts?.loop ?? isAshfoxLoopClip(clip), playOpts?.timeScale ?? 1);
    },
    die(clipName, opts) {
      if (lifecycle !== 'alive') return null;
      lifecycle = 'dying';
      deathOpts = opts;
      deathTimer = 0;
      deathBaseY = root.position.y;
      despawnDone = false;
      services.retireSounds(soundOwner);
      services.retireVfx(soundOwner);
      const clip =
        (clipName ? activeClips.find((c) => c.name === clipName) : undefined) ??
        activeClips.find((c) => ASHFOX_DEATH_CLIP_RE.test(c.name));
      if (!clip) {
        activeAction?.stop();
        activeClip = null;
        activeCues = [];
        enterDead();
        return null;
      }
      return startClip(clip, false, 1);
    },
    stop() {
      activeAction?.stop();
      activeAction = null;
      activeClip = null;
      activeCues = [];
      pendingAnimDt = 0;
      animFrame = 0;
      if (lifecycle === 'alive') holdPosedLod(lod, false);
    },
    update(dt, cameraOrPos) {
      if (actorDisposed || dt < 0) return;
      if (lifecycle === 'dead') {
        deathTimer += dt;
        if (deathOpts?.holdSeconds !== undefined && deathTimer >= deathOpts.holdSeconds) {
          lifecycle = 'despawning';
          deathTimer = 0;
        }
        return;
      }
      if (lifecycle === 'despawning') {
        deathTimer += dt;
        const fade = Math.max(0.01, deathOpts?.fadeSeconds ?? 1);
        const u = Math.min(1, deathTimer / fade);
        root.position.y = deathBaseY - (deathOpts?.sinkMeters ?? 0.6) * u;
        if (u >= 1 && !despawnDone) {
          despawnDone = true;
          root.visible = false;
          deathOpts?.onDespawn?.();
          if (deathOpts?.autoDispose !== false) actor.dispose();
        }
        return;
      }
      const camPos = cameraOrPos ? resolveWorldPos(cameraOrPos, CAM_SCRATCH) : undefined;
      const interval = animLodInterval(root, camPos);
      pendingAnimDt += dt;
      if (interval > 0 && animFrame % interval === 0) {
        mixer.update(pendingAnimDt * timeScale);
        pendingAnimDt = 0;
      }
      if (equipped.size > 0) applyEquippedOffhandIk(root, anchors, indexActorBones(root), equipped);
      animFrame += 1;
      if (activeClip) {
        const dur = Math.max(activeClip.duration, 0);
        const prev = clipTime;
        const next = prev + dt * timeScale;
        if (isLoop && dur > 0) {
          if (next >= dur) {
            fireWindow(prev, dur, firstTick);
            const wrapped = next % dur;
            fireWindow(0, wrapped, true);
            clipTime = wrapped;
          } else {
            fireWindow(prev, next, firstTick);
            clipTime = next;
          }
        } else {
          const clamped = dur > 0 ? Math.min(next, dur) : next;
          fireWindow(prev, clamped, firstTick);
          clipTime = clamped;
        }
        firstTick = false;
        if (lifecycle === 'dying' && dur > 0 && clipTime >= dur) {
          mixer.update(pendingAnimDt * timeScale);
          pendingAnimDt = 0;
          enterDead();
        }
      } else if (lifecycle === 'dying') {
        enterDead();
      }
    },
    onCue(name, cb) {
      const set = listeners.get(name) ?? new Set();
      set.add(cb);
      listeners.set(name, set);
      return () => {
        set.delete(cb);
      };
    },
    dispose() {
      lifecycle = 'disposed';
      if (actorDisposed) return;
      actorDisposed = true;
      equipGen.invalidateAll();
      damageGen.invalidateAll();
      for (const ch of equipped.values()) ch.dispose();
      equipped.clear();
      activeAction?.stop();
      mixer.stopAllAction();
      services.retireSounds(soundOwner);
      services.retireVfx(soundOwner);
      disposeClonedSkeletons(root);
      services.templates.release(activeTemplate);
      root.removeFromParent();
      listeners.clear();
      onDispose();
    },
  };
  return actor;
}
