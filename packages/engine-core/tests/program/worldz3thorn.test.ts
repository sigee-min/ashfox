import { compileShowcaseWorld } from '../support/showworld';
import { assertWorldZ3Civil } from '../support/worldz3';

// Compile the world with its real structure grids, without also building standalone entries
// in its closure. The full sliced workspace path remains covered by the other Z3 world units.
assertWorldZ3Civil(compileShowcaseWorld('thornhold_basin'), 'thornhold_basin', true);
console.log('worldz3civil thornhold tests ok');
