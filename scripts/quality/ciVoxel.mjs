import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const run = (command, ...args) => execFileSync(command, args, { stdio: 'inherit' });
const crate = 'packages/library/sdk/voxel-core';
const manifest = ['--manifest-path', `${crate}/Cargo.toml`];
const target = 'wasm32-unknown-unknown';
run('cargo', 'test', ...manifest);
run('cargo', 'build', '--release', '--example', 'vectors', '--target', target, ...manifest);
const targetDir = process.env.CARGO_TARGET_DIR || `${crate}/target`;
const vectors = `${targetDir}/${target}/release/examples/vectors.wasm`;
const { instance } = await WebAssembly.instantiate(readFileSync(vectors));
assert.equal(instance.exports.main(0, 0), 0);
run(process.execPath, 'scripts/buildVoxel.js', '--rebuild');
