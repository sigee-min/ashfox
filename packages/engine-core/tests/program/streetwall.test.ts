import assert from 'node:assert/strict';
import { waitForMeshoptEncoder } from '../../src/index';
import { WorldInputError, parseWorldSource } from '../../src/project/world';
import { blockDimensions } from '../support/highrise';
import { registerTest } from '../support/pending';
import { testChunkBudget, testCompiledStreetwall } from '../support/streetwall';
import { compileTestWorld } from '../support/world';

const MODULES = Object.keys(blockDimensions);
const failsWith = (code: string) => (error: unknown) =>
  error instanceof WorldInputError && error.detail.code === code;
const world = (boulevard: string, wall: string): string =>
  `ashfox 1
world wall_probe {
  ${MODULES.map((m) => `import "../structures/blocks/${m}.ashfox" as ${m};`).join('\n  ')}
  terrain { size = 192u; chunk_size = 64u; seed = 7; hydrology { rivers = 0; lakes = false; } }
  region core { landform = continent; at = (0, 0); radius = 84; elevation = 24; climate = temperate; blend = 20; }
  boulevard avenue {
    ${boulevard}
    lanes = 8; median = planted; sidewalk_width = 5.5; crossings = [64];
    frontage_setback = 1.5;
    streetwall { ${wall} }
  }
}`;
const WALL = 'podiums = [concourse, foyer]; variants = [storey]; crown = attic;';
const AXIS = 'from = (0, -64); to = (0, 64);';

registerTest(
  (async () => {
    await waitForMeshoptEncoder();
    const product = testCompiledStreetwall(96);
    testChunkBudget(product);

    assert.throws(
      () =>
        compileTestWorld(parseWorldSource(world(AXIS, `${WALL} floors = (100, 110);`), 'w.ashfox')),
      failsWith('world.layout'),
    );
    assert.throws(
      () =>
        compileTestWorld(
          parseWorldSource(world('from = (-48, -48); to = (48, 48);', WALL), 'w.ashfox'),
        ),
      failsWith('world.layout'),
    );
    for (const body of [
      `${WALL} height = 3;`,
      `${WALL} floors = (30, 30);`,
      'variants = [storey]; crown = attic;',
    ]) {
      assert.throws(
        () => parseWorldSource(world(AXIS, body), 'w.ashfox'),
        (e: unknown) => e instanceof WorldInputError && e.detail.code.startsWith('world'),
      );
    }
    console.log('streetwall tests ok');
  })(),
);
