import { checkGreenvaleRenderPair } from './support/greenvale';

// World CLI `front_view` vs `back_view` paired render; verifies distinct frames within 120s.
checkGreenvaleRenderPair('front_view', 'back_view', 160, 100).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
