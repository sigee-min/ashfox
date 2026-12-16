const dir = process.cwd() + '/apps/cli/tests/integration/support/';
require(process.cwd() + '/scripts/tests/tsRegister');
const g = require(dir + 'worldgates'),
  c = require(dir + 'captureCbd');
(async () => {
  for (const name of process.argv.slice(2)) {
    try {
      if (name === 'axis') {
        const a = await c.captureAxes();
        c.testNightAxis(a);
        await c.testDayAxis(a);
      } else if (name === 'day' || name === 'night') await g.testDistrictPlaza(name);
      else await (g[name] || c[name])();
    } catch (e) {
      console.error(e);
      process.exitCode = 1;
    }
  }
})();
