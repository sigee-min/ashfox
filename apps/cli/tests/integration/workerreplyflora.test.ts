import { runReplyTest } from './support/workerreply';
import { assertWorldAtlasReplies, worldReplyTask } from './support/worldreply';

runReplyTest('worker custom flora atlas replies ok', async (probe) => {
  const floraPath = 'assets/sprites/flora/short_grass.ashfox';
  const source = `ashfox 1
sprite short_grass {
  import "std/sprite/tile/flora" as flora;
  profile = item;
  canvas = (64px, 64px);
  ellipse leaf { cx = 31px; cy = 35px; rx = 14px; ry = 22px; material = flora.biome_leaf; shade { form = round; light = top_left; contrast = 2; } }
  outline rim { mode = sel_out; strength = 1; inner_rim = true; }
}`;
  const task = worldReplyTask([{ path: floraPath, source }]);
  await assertWorldAtlasReplies(probe, task, ['flora_base']);
});
