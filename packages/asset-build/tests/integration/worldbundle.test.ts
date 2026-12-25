import { ok, throws } from 'node:assert/strict';
import os from 'node:os';
import * as a from '@ashfox/asset-build';
const GP = '40b303eba8c8b7884c4bb368238cfe7a4eb0fb13bf92ba1f6a8e2ed16993f53f';
const GH = '633196f2d08ec7181da268f1f12240e91f036208c1642b884993caf12ccdcc7b';
const run = async () => {
  const [z, d] = ['0'.repeat(64), Buffer.alloc(40, 42)];
  const mk = (layout: a.WorldDeliveryLayout) =>
    a.buildWorldDeliveryArtifacts('w', [{ path: 'a.bin', bytes: d }], { layout, maxPartBytes: 16 });
  const [bP, bH] = [mk('portable'), mk('hosted')];
  ok(bP.manifest.generation === GP && bH.manifest.generation === GH && bP.files.length === 2);
  ok(bP.manifest.files[0]!.sha256 === bH.manifest.files[0]!.sha256 && bH.files.length === 4);
  throws(() => a.verifyBundle(os.tmpdir(), z));
};
run().catch((e) => (console.error(e), (process.exitCode = 1)));
