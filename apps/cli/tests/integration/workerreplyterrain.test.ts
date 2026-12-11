import { runReplyTest } from './support/workerreply';
import { assertWorldAtlasReplies, worldReplyTask } from './support/worldreply';

runReplyTest('worker custom terrain atlas replies ok', async (probe) => {
  await assertWorldAtlasReplies(
    probe,
    { ...worldReplyTask(), settings: { blocks: { tilePx: 64 } } },
    ['terrain_base', 'terrain_mr', 'terrain_normal'],
  );
});
