import { assertShowcaseVillages } from '../support/villagelife';

// Split from worldlife.test.ts by showcase world: each world compiles in its own unit.
assertShowcaseVillages('aethelgard_openworld', { crown_market: 10, harbor_keep: 12 });
console.log('worldlife aethelgard tests ok');
