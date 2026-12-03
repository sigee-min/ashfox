/**
 * Thornhold: Sellswords ability executors (plugin `executors`):
 * - `sw_slam`: a telegraphed ground slam. The role plays and the cast fx warn at once; after
 *   `windup` seconds a blast (`radius`, `damage`, `impulse`, `falloff`, `propDamage`) hits
 *   the caster's foes and nearby props, with the impact fx and a camera shake.
 * - `sw_warcry`: the warlord's war cry. `status` goes to the retinue (units spawned with
 *   `{retinue: true}`) within `radius`, else to every ally there, and the caster.
 */

const fxCue = (K, v, at) => {
  if (!v || !at) return;
  if (Array.isArray(v)) {
    for (const x of v) fxCue(K, x, at);
    return;
  }
  if (typeof v === 'string') return void K.fx?.vfx?.(v, at, {});
  if (v.vfx) K.fx?.vfx?.(v.vfx, at, v.scale ? { scale: v.scale } : {});
  const snd = v.sound ?? v.sfx;
  if (snd) K.fx?.sound?.(snd, at, { gain: v.gain ?? 0.6, rate: v.rate ?? 1 });
};

const live = (e) => Boolean(e && e.alive !== false && !e.dead);

const ahead = (e, d) => ({
  x: e.position.x - Math.sin(e.yaw || 0) * d,
  y: e.position.y,
  z: e.position.z - Math.cos(e.yaw || 0) * d,
});

const sw_slam = (K, e, ab, ctx) => {
  if (ab.role) K.anim?.play?.(e, ab.role, { loop: false, restart: true });
  const warn = ahead(e, 1.2);
  K.fx?.vfx?.('battle_smoke', warn, { scale: 0.6 });
  K.fx?.interest?.('slam', warn, 0.7, e, 2);
  K.game.after(ab.windup ?? 0.8, () => {
    if (!live(e)) return;
    const at = ahead(e, 1.4);
    const opts = {
      radius: ab.radius ?? 4,
      damage: ab.damage ?? 30,
      from: e,
      impulse: ab.impulse ?? 8,
      falloff: ab.falloff ?? 0.4,
      ability: ctx.id,
    };
    const factions = K.factions?.hostileTo?.(e.faction);
    if (factions) opts.factions = factions;
    if (ab.propDamage) opts.propDamage = ab.propDamage;
    if (ab.propTag) opts.propTag = ab.propTag;
    const hit = K.combat?.blast?.([at.x, at.y + 0.5, at.z], opts) ?? 0;
    fxCue(K, ab.fx?.impact, at);
    const p = K.units?.player;
    const near = live(p) ? Math.hypot(p.position.x - at.x, p.position.z - at.z) : 99;
    const a = near < 12 ? 0.5 : 0.2;
    if (K.feel?.shake) K.feel.shake(a);
    else K.svc?.follow?.shake?.(a);
    K.emit('ability:release', { e, id: ctx.id, at, hit });
  });
  return true;
};

const sw_warcry = (K, e, ab, ctx) => {
  const r = ab.radius ?? 20;
  const near = [];
  for (const u of K.store.with('unit')) {
    if (u === e || !live(u) || u.faction !== e.faction) continue;
    if (Math.hypot(u.position.x - e.position.x, u.position.z - e.position.z) <= r) near.push(u);
  }
  const retinue = near.filter((u) => u.over?.retinue);
  const list = [e, ...(retinue.length ? retinue : near)];
  if (ab.role) K.anim?.play?.(e, ab.role, { loop: false, restart: true });
  const st = ab.status;
  if (st?.id) {
    for (const u of list)
      K.status?.apply?.(u, st.id, { dur: st.dur, stacks: st.stacks ?? 1, src: e });
  }
  fxCue(K, ab.fx?.release, e.position);
  K.fx?.interest?.('warcry', e.position, 0.9, e, 3);
  K.emit('ability:release', { e, id: ctx.id, at: e.position, count: list.length });
  return true;
};

export const EXECS = { sw_slam, sw_warcry };
