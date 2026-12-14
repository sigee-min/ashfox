import * as cache from '@actions/cache';
import { typeProjects } from '../../../scripts/quality/ciProjects.mjs';
import { exchange } from '../../../scripts/quality/ciTypeCache.mjs';

const plan = {
  projects: typeProjects(),
  event: process.env.GITHUB_EVENT_NAME,
  head: process.env.ASHFOX_CI_HEAD_SHA,
};
await exchange(plan, process.env.INPUT_OPERATION, cache);
