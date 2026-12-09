import { assertTierPlanShapes } from '../support/villageplans';

// Split from worldlife.test.ts by settlement tier: walled cities and metropolises lay out
// the largest village plans, so they compile in their own unit.
assertTierPlanShapes('cities');
console.log('worldlife city plan tests ok');
