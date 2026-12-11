import { runReplyTest, showcase } from './support/workerreply';
import { assertWorldAtlasReplies, worldReplyTask } from './support/worldreply';

runReplyTest('worker custom flora atlas replies ok', async (probe) => {
  const floraPath = 'assets/sprites/flora/short_grass.ashfox';
  const task = worldReplyTask([
    { path: floraPath, source: showcase(floraPath).replace('34px, 22px', '34px, 18px') },
  ]);
  await assertWorldAtlasReplies(probe, task, ['flora_base']);
});
