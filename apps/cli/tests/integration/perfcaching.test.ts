import { checkCache } from './support/cache';
import { withTempDir } from './support/observecheck';

withTempDir('ashfox-cache-', (temp) => checkCache(temp, false)).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
