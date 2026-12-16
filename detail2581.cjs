const dir = process.cwd() + '/apps/cli/tests/integration/support/';
require(process.cwd() + '/scripts/tests/tsRegister');
const g = require(dir + 'worldgates'),
  c = require(dir + 'worldcapture'),
  fs = require('fs');
const shots = [
  ['sedan', '-5,19.3,34.7', '-1.08,18.65,31.56', 36],
  ['tree', '1.1,19.7,8.7', '7.5,22,5.5', 48],
  ['gradient', '-10.2,19.1,3.2', '-11.5,18.55,4.5', 43],
];
(async () => {
  const file = g.streetFile('transit'),
    names = shots.map((s) => s[0]);
  fs.writeFileSync(
    file,
    fs
      .readFileSync(file, 'utf8')
      .replace(
        /}\s*$/,
        shots
          .map(
            ([name, pos, target, fov]) =>
              `preview ${name} {camera=perspective; at=(${pos}); target=(${target}); camera { fov=${fov}; } stage=noon; size=(720,450); }`,
          )
          .join('\n') + '\n}',
      ),
  );
  const frames = await c.captureWorldFrames(file, (p) =>
    names.map((n) => c.declaredWorldShot(p, n)),
  );
  g.saveWorldCaptureArtifacts('transit', names, frames);
})();
