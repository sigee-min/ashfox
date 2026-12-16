const dir = process.cwd() + '/apps/cli/tests/integration/support/';
require(process.cwd() + '/scripts/tests/tsRegister');
const g = require(dir + 'worldgates'),
  c = require(dir + 'worldcapture');
(async () => {
  for (const [name, view] of [
    ['district', 'paving'],
    ['transit', 'asphalt'],
  ]) {
    const file = g.streetFile(name);
    const frames = await c.captureWorldFrames(file, (p) => [c.declaredWorldShot(p, view)], {
      sharedViews: [view],
    });
    g.saveWorldCaptureArtifacts(name, [view], frames);
  }
})();
