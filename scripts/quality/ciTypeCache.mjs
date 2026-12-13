import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { buildDir, digest, root } from './ciProjects.mjs';

const directory = (base, id) => {
  if (!/^[\w.-]+-(?:src|tests|fixtures)$/.test(id)) throw new Error('Invalid project ' + id);
  return path.join(base, buildDir, id);
};

const receipt = (dir, project) => {
  const outputs = [
    'build.tsbuildinfo',
    ...project.config.files
      .filter((file) => !file.endsWith('.d.ts') && /\.tsx?$/.test(file))
      .map((file) => 'out/' + file.slice('../../../'.length).replace(/\.tsx?$/, '.d.ts')),
  ].sort();
  const actual = fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => {
      if (!entry.isFile()) throw new Error('Unexpected cache link');
      return path.relative(dir, path.join(entry.parentPath, entry.name)).replaceAll(path.sep, '/');
    })
    .filter((file) => file !== 'receipt.json')
    .sort();
  if (!isDeepStrictEqual(actual, outputs))
    throw new Error('Incomplete project outputs for ' + project.id);
  let bytes = 0;
  const hashes = outputs.map((file) => {
    const data = fs.readFileSync(path.join(dir, file));
    bytes += data.length;
    return digest(data);
  });
  return { key: project.key, bytes, hash: digest(JSON.stringify(hashes)) };
};

export const seal = (project, base = root) => {
  const dir = directory(base, project.id);
  const record = receipt(dir, project);
  fs.writeFileSync(path.join(dir, 'receipt.json'), JSON.stringify(record));
  return record;
};

export const verify = (project, base = root) => {
  const dir = directory(base, project.id);
  if (!fs.existsSync(dir)) return null;
  try {
    const expected = JSON.parse(fs.readFileSync(path.join(dir, 'receipt.json'), 'utf8'));
    const actual = receipt(dir, project);
    if (isDeepStrictEqual(expected, actual)) return actual;
  } catch {
    // A partial archive must never leave build info that could suppress diagnostics.
  }
  fs.rmSync(dir, { recursive: true, force: true });
  return null;
};

const uploadAllowed = (plan, env) =>
  plan.event === 'push' &&
  env.GITHUB_EVENT_NAME === 'push' &&
  env.GITHUB_REF === 'refs/heads/main' &&
  plan.head === env.GITHUB_SHA &&
  env.CI_ON_MAIN_PUSH === 'true';

const restore = async (project, cache, base) => {
  const dir = directory(base, project.id);
  fs.rmSync(dir, { recursive: true, force: true });
  try {
    const match = await cache.restoreCache([dir], project.key, []);
    const record = match === project.key && verify(project, base);
    if (record) return { result: 'hit', bytes: record.bytes };
  } catch (error) {
    console.warn('TypeScript restore failed', project.id, error.message);
  }
  fs.rmSync(dir, { recursive: true, force: true });
  return { result: 'miss', bytes: 0 };
};

const save = async (project, cache, base) => {
  const dir = directory(base, project.id);
  const record = verify(project, base);
  if (!record) throw new Error('Missing successful build for ' + project.id);
  try {
    const id = await cache.saveCache([dir], project.key);
    if (id > 0) return { result: 'published', bytes: record.bytes };
  } catch (error) {
    console.warn('TypeScript publish failed', project.id, error.message);
  }
  return { result: 'unavailable', bytes: 0 };
};

export const exchange = async (plan, operation, cache, env = process.env, base = root) => {
  if (!['restore', 'save'].includes(operation)) throw new Error('Invalid cache operation');
  if (operation === 'save' && !uploadAllowed(plan, env))
    throw new Error('Untrusted cache publication');
  const state = path.join(base, buildDir, 'hits.json');
  const hits = operation === 'save' ? JSON.parse(fs.readFileSync(state, 'utf8')) : [];
  const projects = plan.projects.filter((project) => !hits.includes(project.key));
  const task = operation === 'restore' ? restore : save;
  const results = await Promise.all(
    projects.map(async (project) => {
      const started = Date.now();
      const { result, bytes } = await task(project, cache, base);
      return {
        id: project.id,
        key: project.key,
        result,
        outputBytes: bytes,
        elapsedMs: Date.now() - started,
      };
    }),
  );
  if (operation === 'restore') {
    fs.mkdirSync(path.dirname(state), { recursive: true });
    fs.writeFileSync(
      state,
      JSON.stringify(results.filter((row) => row.result === 'hit').map((row) => row.key)),
    );
  }
  console.log(JSON.stringify({ operation, results }));
  return results;
};
