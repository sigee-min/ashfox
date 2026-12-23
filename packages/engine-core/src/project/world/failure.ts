/** Owner of world source failures: the error that every world reader and binder throws. */
import { createDomainFail } from '../program/syntax/blockLowering';
import { SourceInputError, type SourceInputDetail } from '../source/failure';

export class WorldInputError extends SourceInputError {
  constructor(detail: SourceInputDetail) {
    super(detail);
    this.name = 'WorldInputError';
  }
}

export const failWorld = createDomainFail('world.syntax', 'world', (detail) => {
  throw new WorldInputError(detail);
});

/** Fails a world `import` that is not a relative structure source consumed by `place`. */
export const failWorldImport = createDomainFail('world.import', 'world', (detail) => {
  throw new WorldInputError(detail);
});
