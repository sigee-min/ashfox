import assert from 'node:assert/strict';
import path from 'node:path';
import { mock } from 'node:test';
import { BuildFailure } from '@ashfox/asset-build';
import { ChromeRenderer } from '../../src/observe/chrome';
import { MEDIA_LIMIT_BYTES, renderMedia } from '../../src/observe/operations';
import { prepare, readObservationFileSnapshot } from '../../src/observe/prepare';

const verifyMediaBudget = async (): Promise<void> => {
  const source = path.resolve(
    __dirname,
    '../../../../docs/showcase/assets/sprites/seed_pouch.ashfox',
  );
  const asset = prepare(readObservationFileSnapshot(source), { previewViews: ['default'] });
  const renderer = new ChromeRenderer();
  mock.method(renderer, 'start', async () => {});
  let reply: unknown;
  mock.method(renderer, 'evaluate', async (expression: string) =>
    expression.startsWith('AshfoxObserver.capture(') ? reply : undefined,
  );
  const signal = new AbortController().signal;
  const render = () => renderMedia(asset, 'default', renderer, signal);

  const limit = MEDIA_LIMIT_BYTES;
  assert.equal(limit, 32 * 1024 * 1024);
  // One padding character distinguishes the exact limit from a one-byte overflow.
  const prefix = 'AAAA'.repeat((limit - 2) / 3);
  const atLimit = prefix + 'AAE=';
  const overLimit = prefix + 'AAEA';
  assert.equal(atLimit.length, overLimit.length);

  let decodeCalls = 0;
  const bufferFrom = Buffer.from;
  Buffer.from = new Proxy(bufferFrom, {
    apply(target, thisArg, args) {
      if (args[1] === 'base64') decodeCalls++;
      return Reflect.apply(target, thisArg, args);
    },
  });
  try {
    reply = { mime: 'image/png', data: atLimit };
    const accepted = await render();
    assert.equal(accepted.mime, 'image/png');
    assert.equal(accepted.bytes.length, limit);
    assert.equal(accepted.bytes[limit - 1], 1);
    assert.equal(decodeCalls, 1);

    reply = { mime: 'image/png', data: overLimit };
    await assert.rejects(
      render,
      (error: unknown) => error instanceof BuildFailure && error.code === 'observe.budget',
    );
    assert.equal(decodeCalls, 1, 'over-budget media must be rejected before decoding');

    reply = { mime: 'image/png', data: [0, 1, 2] };
    await assert.rejects(
      render,
      (error: unknown) => error instanceof BuildFailure && error.code === 'capture.render',
    );
    assert.equal(decodeCalls, 1, 'malformed media must be rejected before decoding');
  } finally {
    Buffer.from = bufferFrom;
  }
};

void verifyMediaBudget();
