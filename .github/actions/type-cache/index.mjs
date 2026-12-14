import { execFileSync } from 'node:child_process';
import * as cache from '@actions/cache';
import { typeProjects } from '../../../scripts/quality/ciProjects.mjs';
import { exchange } from '../../../scripts/quality/ciTypeCache.mjs';

// GitHub runs JS actions with its bundled Node. The shell builds declarations
// with setup-node on PATH, which can differ even within the same major.
const compilerVersion = execFileSync('node', ['--version'], { encoding: 'utf8' }).trim();
const plan = {
  projects: typeProjects(null, undefined, compilerVersion),
  event: process.env.GITHUB_EVENT_NAME,
  head: process.env.ASHFOX_CI_HEAD_SHA,
};
await exchange(plan, process.env.INPUT_OPERATION, cache);
