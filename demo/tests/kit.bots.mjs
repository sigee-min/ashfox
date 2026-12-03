/**
 * Scripted players for the kit harness (kit contract §11.2). A bot is `{ name, frame(H, i) }`
 * and returns a scripted input frame (`move`, `press`, held actions, `intents`). Bots read
 * the sim through public state only and act through input and intents, so a run can be
 * replayed from its input log.
 *
 * The brawler reproduces the pre-kit `game.test.mjs` bot; that is the bot the siege golden
 * files were recorded with.
 */

const ATTACK_EVERY = 20;
const CHASE_RANGE = 30;
const STOP_AT = 1.6;
const SWING_AT = 2.4;

const live = (e) => Boolean(e) && e.alive !== false && !e.dead;

const playerOf = (H) => {
  const K = H.K;
  return K?.units?.player ?? K?.hero?.player ?? K?.player ?? null;
};

/** Live foes of the player in ascending id (factions, or the store). */
export const foesOf = (H, pl) => {
  const K = H.K;
  if (!K) return [];
  if (K.factions?.foes) return K.factions.foes(pl).filter(live);
  const units = K.store?.with ? K.store.with('unit') : [];
  return units.filter((e) => live(e) && e !== pl && e.faction && e.faction !== pl.faction);
};

/** Nearest in list order with a strict `<`, so ties go to the lower id. */
const nearestOf = (pl, list) => {
  let best = null;
  let bestD = Infinity;
  for (const e of list) {
    const d = Math.hypot(e.position.x - pl.position.x, e.position.z - pl.position.z);
    if (d < bestD) [best, bestD] = [e, d];
  }
  return { best, bestD };
};

const NO_MOVE = () => ({ move: { x: 0, y: 0 } });

/** Camera-relative input that walks towards `to` and swings when close. */
const chase = (H, pl, to, d) => {
  const dx = (to.position.x - pl.position.x) / d;
  const dz = (to.position.z - pl.position.z) / d;
  const f = H.follow.forward();
  const r = H.follow.basis(1, 0);
  const move = d > STOP_AT ? { x: dx * r.x + dz * r.z, y: dx * f.x + dz * f.z } : { x: 0, y: 0 };
  return { move, press: d < SWING_AT && H.game.frame % ATTACK_EVERY === 0 ? ['attack'] : [] };
};

export const idle = () => ({ name: 'idle', frame: () => null });

/** Walks to the nearest live foe within 30 m and swings when close. */
export const brawler = () => ({
  name: 'brawler',
  frame(H) {
    const pl = playerOf(H);
    if (!pl || pl.dead) return NO_MOVE();
    const { best, bestD } = nearestOf(pl, foesOf(H, pl));
    if (!best || bestD > CHASE_RANGE) return NO_MOVE();
    return chase(H, pl, best, bestD);
  },
});

const ACT_EVERY = 30;

/** True when the current flow phase waits for the bell (a day / prep phase). */
const inPrep = (K) => {
  const phase = K?.flow?.phase;
  if (!phase) return false;
  const def = K.spec?.tables?.flow?.phases?.[phase] ?? K.T?.flow?.phases?.[phase];
  return def?.until === 'intent:bell' || phase === 'prep' || phase === 'day';
};

const priceOf = (K, offer) => {
  const co = K.T?.companies?.[offer?.company ?? offer?.id];
  return offer?.price ?? offer?.cost ?? co?.price ?? Infinity;
};

const postsOf = (K) => K.T?.posts ?? K.spec?.tables?.posts ?? {};

const allowed = (K, company, post) => {
  if (!post.allow) return true;
  const unit = K.T?.units?.[company.unit ?? K.T?.companies?.[company.kind]?.unit];
  const kind = unit?.brain?.id ?? unit?.kind;
  return post.allow.includes(kind) || (company.tags || []).some((t) => post.allow.includes(t));
};

/** Cheapest affordable offer index, or -1. */
const cheapestOffer = (K) => {
  const offers = K.shop?.offers?.() ?? [];
  let best = -1;
  let bestPrice = Infinity;
  offers.forEach((o, i) => {
    const price = priceOf(K, o);
    if (!o?.sold && price < bestPrice && (K.econ?.can?.(price) ?? true)) {
      [best, bestPrice] = [i, price];
    }
  });
  return best;
};

/**
 * First allowed post with room for `company`, in post key order (the gate first): a player
 * stacks the funnel before spreading out along quiet walls.
 */
const pickPost = (K, company, companies) => {
  for (const [id, post] of Object.entries(postsOf(K))) {
    if (id === 'reserve' || post.follow) continue;
    const fill = companies.filter((c) => c.post === id).length;
    if (fill < (post.cap ?? Infinity) && allowed(K, company, post)) return id;
  }
  return null;
};

/**
 * In a prep phase: hires the cheapest affordable offer until `maxHires`, posts unassigned
 * companies on the least-filled allowed post, then rings the bell. Otherwise a brawler.
 */
export const shopper = ({ maxHires = 3 } = {}) => {
  const fight = brawler();
  let hires = 0;
  let rungAt = -1;
  return {
    name: 'shopper',
    frame(H, i) {
      const K = H.K;
      if (!inPrep(K)) return fight.frame(H, i);
      if (H.game.frame % ACT_EVERY !== 0) return NO_MOVE();
      const night = K.flow?.n ?? 0;
      if (hires < maxHires) {
        const offer = cheapestOffer(K);
        if (offer >= 0) {
          hires += 1;
          return { ...NO_MOVE(), intents: [{ kind: 'hire', payload: { offer } }] };
        }
      }
      const companies = K.squads?.list?.() ?? [];
      let loose = null;
      let post = null;
      for (const c of companies) {
        if (c.post && c.post !== 'reserve') continue;
        post = pickPost(K, c, companies);
        if (post) {
          loose = c;
          break;
        }
      }
      if (post) {
        return {
          ...NO_MOVE(),
          intents: [{ kind: 'assign', payload: { company: loose.id, post } }],
        };
      }
      if (rungAt === night) return NO_MOVE();
      rungAt = night;
      hires = 0;
      return { ...NO_MOVE(), intents: [{ kind: 'bell', payload: {} }] };
    },
  };
};

const FOCUS_EVERY = 1200;

/** A brawler that every 20 s orders all companies to focus the nearest priority/large foe. */
export const commander = () => {
  const fight = brawler();
  return {
    name: 'commander',
    frame(H, i) {
      const out = fight.frame(H, i);
      const pl = playerOf(H);
      if (!pl || pl.dead || H.game.frame % FOCUS_EVERY !== 0) return out;
      const tagged = foesOf(H, pl).filter(
        (e) => e.tags?.has?.('priority') || e.tags?.has?.('large'),
      );
      const { best } = nearestOf(pl, tagged);
      if (!best) return out;
      const order = { company: 'all', kind: 'focus', target: best.id };
      return { ...out, intents: [{ kind: 'order', payload: order }] };
    },
  };
};

export const BOTS = { idle, brawler, bot: brawler, shopper, commander };

/** A bot from a name (`'idle'`, `'brawler'` or its alias `'bot'`, ...), a factory or a bot. */
export const resolveBot = (bot) => {
  if (!bot) return null;
  if (typeof bot === 'string') {
    const make = BOTS[bot];
    if (!make) throw new Error(`unknown bot ${bot}`);
    return make();
  }
  if (typeof bot === 'function') return bot();
  return bot;
};
