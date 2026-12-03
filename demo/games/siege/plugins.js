import { fmt } from '../../kit/index.js';
import { buildWalls } from './walls.js';

/**
 * Thornhold glue on the kit (contract §7.1 plugins): the palisade build, the defenders at
 * their posts, the raid bridge (a goblin past the hold line counts towards the `reach`
 * lose rule) and the breach toast.
 */

/** The melee brain reports raiders through `flow.send('raid', e)`; count them as reaches. */
const bridgeRaids = (K) => {
  const send = K.flow.send;
  K.flow.send = (kind, e) => {
    if (kind !== 'raid') return send(kind, e);
    K.emit('unit:reach', { e });
    return true;
  };
};

const build = (K) => {
  bridgeRaids(K);
  buildWalls(K);
  for (const p of K.L.group('rangerPosts')) K.units.spawn('ranger', p);
  for (const p of K.L.group('magePosts')) K.units.spawn('mage', p);
};

const onBroken = (K, { p }) => {
  if (!p?.tags?.has('wall') || K.flow?.ended) return;
  const text = K.S.toastBreach;
  if (text != null) K.svc.hud.toast?.(fmt(text, {}), 2600);
};

export default {
  build,
  on: { 'prop:broken': onBroken },
};
