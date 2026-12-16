import assert from 'node:assert/strict';
import { compile, source } from '../support/eyeprobe';

const red = source
  .replace('bg = #', 'red = #ff0000; bg = #')
  .replace('fill = dark;', 'fill = red;');
assert.ok(compile(red).ok);
assert.ok(compile(red.replace('#233140', '#ff0000')).ok);
const flat = compile(red.replace('fill = pale; }\n      }', 'fill = red; }\n      }'));
assert.ok(!flat.ok && flat.diagnostics.some((d) => d.code === 'asset.missing-visible-eyes'));
