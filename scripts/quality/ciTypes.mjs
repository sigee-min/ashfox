import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { buildDir, root, typeProjects } from './ciProjects.mjs';
import { readPlan } from './ciContract.mjs';

import { seal, verify } from './ciTypeCache.mjs';
const require = createRequire(import.meta.url);
const write = (file, value) => {
  const content = JSON.stringify(value);
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === content) return;
  fs.writeFileSync(file, content);
};

const configure = (projects, base) => {
  const dir = path.join(base, buildDir, 'configs');
  fs.mkdirSync(dir, { recursive: true });
  for (const { id, config } of projects) write(path.join(dir, id + '.json'), config);
  const solution = path.join(dir, 'tsconfig.json');
  write(solution, {
    files: [],
    references: projects.filter((p) => p.selected).map((p) => ({ path: './' + p.id + '.json' })),
  });
  return solution;
};

export const buildTypes = (projects, base = root, stdio = 'inherit') => {
  if (!projects.length) return { status: 0 };
  for (const project of projects) verify(project, base);
  const solution = configure(projects, base);
  const result = spawnSync(
    process.execPath,
    [require.resolve('typescript/bin/tsc'), '-b', solution, '--pretty', 'false'],
    { cwd: base, stdio, encoding: 'utf8' },
  );
  if (result.error) throw result.error;
  if (result.status === 0) for (const project of projects) seal(project, base);
  return result;
};

if (import.meta.main) {
  const projects = process.env.ASHFOX_CI_PLAN
    ? readPlan(process.env.ASHFOX_CI_PLAN).projects
    : typeProjects();
  process.exitCode = buildTypes(projects).status ?? 1;
}
