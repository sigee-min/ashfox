import { planDirectoryWorld } from '../../src/compiler/directory/world';

export const prepareDirectoryWorld = (...args: Parameters<typeof planDirectoryWorld>) => {
  const plan = planDirectoryWorld(...args);
  return { unit: plan.unit, paths: plan.paths, world: plan.build() };
};
