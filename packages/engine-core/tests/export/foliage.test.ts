import { generateAllRuntimeSdks } from '../../src/sdk';

require('./fixtures/foliage/fixture')();
require('./fixtures/foliage/bindings')(generateAllRuntimeSdks(['world.demo']));
