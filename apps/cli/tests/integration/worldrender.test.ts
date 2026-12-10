import { checkGreenvaleRenderPair } from './support/greenvale';

// World CLI `perspective` vs `rear` paired render; verifies distinct frames within 120s.
checkGreenvaleRenderPair('perspective', 'rear', 320, 200).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
