import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { typeProjects, buildDir } from './ciProjects.mjs';
import { exchange, verify } from './ciTypeCache.mjs';
import { buildTypes } from './ciTypes.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-types-'));
const write = (file, source) => {
  const target = path.join(dir, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, source);
};
const shared = 'packages/plugin/src/index.ts';
const leaf = 'apps/example/src/index.ts';
const check = 'apps/example/tests/new.test.ts';
const isolated = 'packages/unrelated/src/index.ts';
const projects = (changed) => typeProjects(changed, dir);
const keys = (rows) => Object.fromEntries(rows.map((p) => [p.id, p.key]));
const changedKeys = (a, b) =>
  Object.keys(a)
    .filter((id) => a[id] !== b[id])
    .sort();
const build = (rows) => {
  const result = buildTypes(rows, dir, 'pipe');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return rows.map((project) => verify(project, dir));
};

const seed = () => {
  write(
    'tsconfig.json',
    JSON.stringify({
      compilerOptions: {
        strict: true,
        types: [],
        skipLibCheck: true,
        lib: ['ES2022'],
        moduleResolution: 'node',
        baseUrl: '.',
        paths: { plugin: [shared] },
      },
      include: ['apps/**/*.ts', 'packages/**/*.ts'],
    }),
  );
  write('package.json', '{}');
  write('package-lock.json', '{}');
  write(shared, 'export const count:number=1;');
  write(leaf, "export {count} from 'plugin';");
  write(check, "import {count} from '../src'; const valid:number=count;");
  write(isolated, 'export const alone=true;');
};

const edits = () => {
  const before = projects();
  assert.equal(before.length, 4);
  const cold = build(before);
  assert.deepEqual(build(projects()), cold);
  const selected = projects([leaf]);
  assert.deepEqual(
    selected.filter((p) => p.selected).map((p) => p.id),
    ['apps-example-src', 'apps-example-tests'],
  );
  assert.equal(selected[0].selected, false);
  write(leaf, "export {count} from 'plugin'; export const label='new';");
  const leafResult = build(projects([leaf]));
  fs.rmSync(path.join(dir, buildDir), { recursive: true, force: true });
  assert.deepEqual(build(projects([leaf])), leafResult);
  const after = keys(projects());
  assert.deepEqual(changedKeys(keys(before), after), ['apps-example-src', 'apps-example-tests']);
  write(shared, 'export const count:number=2;');
  assert.deepEqual(changedKeys(after, keys(projects())), [
    'apps-example-src',
    'apps-example-tests',
    'packages-plugin-src',
  ]);
  const warm = build(projects([shared]));
  fs.rmSync(path.join(dir, buildDir), { recursive: true, force: true });
  assert.deepEqual(build(projects([shared])), warm);
  const all = projects();
  write('package-lock.json', '{"lockfileVersion":3}');
  assert.equal(changedKeys(keys(all), keys(projects())).length, all.length);
  const global = build(projects());
  fs.rmSync(path.join(dir, buildDir), { recursive: true, force: true });
  assert.deepEqual(build(projects()), global);
  write(shared, "export const count='broken';");
  const invalid = buildTypes(projects([shared]), dir, 'pipe');
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stdout, /new.test.ts.*TS2322/);
  write(shared, 'export const count:number=2;');
};

const archives = async () => {
  const rows = projects([isolated]);
  const [project] = rows;
  const [receipt] = build(rows);
  // The action host cannot substitute its own patch level for the build Node.
  const actionRows = typeProjects([isolated], dir, process.version);
  const other = typeProjects([isolated], dir, process.version + '-other');
  assert.notEqual(other[0].key, project.key);
  assert.deepEqual(actionRows, rows);
  const plan = { event: 'push', head: 'abc', projects: actionRows };
  const env = {
    CI_ON_MAIN_PUSH: 'true',
    GITHUB_SHA: 'abc',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_EVENT_NAME: 'push',
  };
  const archive = path.join(dir, 'archive');
  const cache = {
    restoreCache: ([dest], key) => {
      fs.cpSync(archive, dest, { recursive: true });
      return key;
    },
    saveCache: ([source]) => {
      fs.cpSync(source, archive, { recursive: true });
      return 1;
    },
  };
  const run = (mode, api = cache) =>
    exchange(plan, mode, api, env, dir).then((result) => result[0].result);
  await assert.rejects(
    exchange({ ...plan, event: 'pull_request' }, 'save', cache, env, dir),
    /Untrusted/,
  );
  await assert.rejects(
    exchange(plan, 'save', cache, { ...env, GITHUB_SHA: 'stale' }, dir),
    /Untrusted/,
  );
  assert.equal(
    await run('restore', {
      restoreCache() {
        throw new Error('outage');
      },
    }),
    'miss',
  );
  assert.deepEqual(build(rows), [receipt]);
  assert.equal(await run('save'), 'published');
  assert.equal(await run('restore'), 'hit');
  assert.deepEqual(verify(project, dir), receipt);
  fs.writeFileSync(path.join(archive, 'build.tsbuildinfo'), 'corrupt');
  assert.equal(await run('restore'), 'miss');
  assert.deepEqual(build(rows), [receipt]);
  fs.rmSync(path.join(dir, buildDir, project.id, 'out'), { recursive: true });
  assert.equal(verify(project, dir), null);
  assert.deepEqual(build(rows), [receipt]);
};

try {
  seed();
  edits();
  await archives();
  console.log('CI project reference and cache fixtures passed');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
