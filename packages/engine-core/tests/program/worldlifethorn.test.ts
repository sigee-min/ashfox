import { assertShowcaseVillages } from '../support/villagelife';

// Split from worldlife.test.ts by showcase world: each world compiles in its own unit.
assertShowcaseVillages('thornhold_basin', { thornhold: 15 });
console.log('worldlife thornhold tests ok');
