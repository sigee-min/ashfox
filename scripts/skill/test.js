'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const { DOCS_TOPICS, SKILL_INSTALL_TARGETS } = require('@ashfox/internal-contracts');
const { packageCli } = require('../release/package');
const { version } = require('../../package.json');

const root = path.resolve(__dirname, '../..');
const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-skill-')));
const home = path.join(cwd, 'home');
const read = (file) => fs.readFileSync(file, 'utf8');
const local = (file) => path.join(cwd, file);
const bundled = local('package/dist/ashfox.cjs');
const standalone = local('ashfox.cjs');
const run = (bin, args, fail = false, extra = {}) => {
  const result = spawnSync(
    process.execPath,
    ['--require', local('offline.cjs'), bin, ...args.split(' ')],
    {
      cwd,
      encoding: 'utf8',
      timeout: 20000,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, HOME: home, USERPROFILE: home, ...extra },
    },
  );
  if (fail) {
    assert.ok(result.status > 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).ok, false);
  } else assert.equal(result.status, 0, result.stderr);
  return result.stdout;
};
try {
  fs.mkdirSync(home);
  fs.writeFileSync(
    local('offline.cjs'),
    `
const deny=()=>{throw new Error("offline")};
require('node:net').Socket.prototype.connect=globalThis.fetch=deny;
if(process.env.FAIL_WRITE){
 const fs=require('node:fs'),link=fs.linkSync;let writes=0;
 fs.linkSync=(...args)=>{if(++writes===2)throw new Error("simulated disk failure");link(...args)};
}
`,
  );
  process.env.npm_config_offline = 'true';
  process.env.npm_config_update_notifier = 'false';
  process.env.npm_config_cache = local('cache');
  packageCli(root, cwd);
  execFileSync('tar', ['-xzf', 'ashfox-cli.tgz'], { cwd });
  fs.copyFileSync(bundled, standalone);
  const skill = read(path.join(root, 'docs/skills/ashfox/SKILL.md'));
  for (const cli of [standalone, bundled]) {
    assert.equal(run(cli, '--version').trim(), version);
    assert.deepEqual(JSON.parse(run(cli, 'docs --json')).result.topics, DOCS_TOPICS);
    const inventory = JSON.parse(run(cli, 'skills --json')).result;
    assert.equal(inventory.version, version);
    assert.deepEqual(
      inventory.clients,
      SKILL_INSTALL_TARGETS.map((target) => ({
        ...target,
        files: target.client === 'codex' ? ['SKILL.md', 'agents/openai.yaml'] : ['SKILL.md'],
      })),
    );
    assert.equal(run(cli, 'skills show ashfox'), skill);
    assert.ok(run(cli, 'docs agent').includes('/v' + version + '/ashfox-cli.tgz'));
  }
  assert.equal(run(standalone, 'docs schema --json'), run(bundled, 'docs schema --json'));
  run(bundled, 'docs export --out manual');
  const exported = (name) => read(local('manual/' + name));
  for (const { topic, source } of DOCS_TOPICS)
    assert.equal(
      JSON.parse(run(standalone, 'docs ' + topic + ' --json')).result.markdown,
      exported(source),
    );
  assert.equal(exported('skills/ashfox/SKILL.md'), skill);
  assert.match(exported('translations/ko/guides/install.md'), /ashfox skills install ashfox/);
  for (const name of ['language/model.md', 'showcase/assets/models/climbing_gecko.ashfox'])
    assert.equal(exported(name), read(path.join(root, 'docs', name)));
  assert.ok(!fs.existsSync(local('manual/architecture')));
  fs.mkdirSync(local('collision/language'), { recursive: true });
  fs.writeFileSync(local('collision/language/hooks.md'), 'keep');
  run(bundled, 'docs export --out collision', true);
  assert.deepEqual(fs.readdirSync(local('collision')), ['language']);
  fs.symlinkSync(home, local('linked'), 'junction');
  run(standalone, 'docs export --out linked', true);
  run(standalone, 'docs export --out manual/../linked/new/docs');
  assert.equal(read(local('home/new/docs/skills/ashfox/SKILL.md')), skill);
  const install = 'skills install ashfox --client cursor --scope project --json';
  const file = local('.cursor/skills/ashfox/SKILL.md');
  run(bundled, install, true, { FAIL_WRITE: '1' });
  assert.ok(!fs.existsSync(local('.cursor')));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'foreign');
  run(bundled, install + ' --replace', true);
  assert.equal(read(file), 'foreign');
  fs.unlinkSync(file);
  run(bundled, install);
  assert.equal(read(file), skill);
  assert.ok(!fs.existsSync(path.join(path.dirname(file), 'agents')));
  const stamp = fs.statSync(file).mtimeMs;
  assert.equal(JSON.parse(run(standalone, install)).result.changed, false);
  assert.equal(fs.statSync(file).mtimeMs, stamp);
  const user = install.replace('project', 'user');
  const linked = { HOME: local('linked'), USERPROFILE: local('linked') };
  fs.symlinkSync(cwd, local('home/.cursor'), 'junction');
  run(standalone, user, true, linked);
  fs.unlinkSync(local('home/.cursor'));
  run(standalone, user, false, linked);
  assert.equal(read(path.join(home, '.cursor/skills/ashfox/SKILL.md')), skill);
  const next = local('next.cjs');
  const release = version + '-offline';
  const build = 'require("./apps/cli/build").buildCli(...process.argv.slice(1))';
  execFileSync(process.execPath, ['-e', build, next, release], { cwd: root });
  assert.ok(run(next, 'docs agent').includes('/v' + release + '/ashfox-cli.tgz'));
  assert.match(run(next, install, true), /--replace/);
  fs.writeFileSync(path.join(path.dirname(file), 'notes'), 'keep');
  run(next, install + ' --replace', true, { FAIL_WRITE: '1' });
  assert.equal(JSON.parse(run(bundled, install)).result.changed, false);
  run(next, install + ' --replace');
  assert.equal(JSON.parse(run(next, install)).result.changed, false);
  assert.equal(read(path.join(path.dirname(file), 'notes')), 'keep');
  const receipt = path.join(path.dirname(file), '.ashfox-skill.json');
  const saved = read(receipt);
  for (const invalid of ['{', saved.replace('SKILL.md', '../SKILL.md')]) {
    fs.writeFileSync(receipt, invalid);
    assert.match(run(next, install + ' --replace', true), /cli.destination/);
  }
  fs.writeFileSync(receipt, saved);
  const codex = install.replace('cursor', 'codex') + ' --replace';
  const adapter = local('.codex/skills/ashfox/agents/openai.yaml');
  fs.renameSync(local('.cursor'), local('.codex'));
  fs.mkdirSync(path.dirname(adapter));
  fs.writeFileSync(adapter, 'foreign');
  run(bundled, codex, true);
  assert.equal(read(adapter), 'foreign');
  fs.unlinkSync(adapter);
  run(bundled, codex);
  fs.renameSync(local('.codex'), local('.cursor'));
  const extra = adapter.replace('.codex', '.cursor');
  run(next, install + ' --replace', true, { FAIL_WRITE: '1' });
  assert.match(read(extra), /\$ashfox/);
  run(next, install + ' --replace');
  assert.ok(!fs.existsSync(extra));
  fs.writeFileSync(file, 'custom');
  run(bundled, install + ' --replace', true);
  assert.equal(read(file), 'custom');
} finally {
  fs.rmSync(cwd, { recursive: true, force: true });
}
