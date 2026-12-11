import fs from 'node:fs';
import path from 'node:path';
import { runReplyTest } from './support/workerreply';
import { assertWorldAtlasReplies, worldReplyTask } from './support/worldreply';

runReplyTest('worker custom flora atlas replies ok', async (probe) => {
  const floraPath = 'assets/sprites/flora/short_grass.ashfox';
  const source = fs.readFileSync(path.join(__dirname, '../../../../showcase', floraPath), 'utf8');
  const task = worldReplyTask([
    { path: floraPath, source: source.replace('34px, 22px', '34px, 18px') },
  ]);
  await assertWorldAtlasReplies(probe, task, ['flora_base']);
});
