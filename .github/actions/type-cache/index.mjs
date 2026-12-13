import * as cache from '@actions/cache';
import { readPlan } from '../../../scripts/quality/ciContract.mjs';
import { exchange } from '../../../scripts/quality/ciTypeCache.mjs';

const plan = readPlan(process.env.ASHFOX_CI_PLAN);
await exchange(plan, process.env.INPUT_OPERATION, cache);
