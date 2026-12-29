/** A world of a workspace laid out and resolved, as `writeRegional` takes it. */
import {
  readRegionalWorld,
  type RegionalWorldSource,
} from '../../../../../compiler/directory/regionalWorld';
import { worldModelBinding } from '../../../../../../../../packages/library/sdk/spec/lifeModels';
import type { RegionalDesign } from '../../../../../../../library/sdk/spec/regionalIndex';
import { sourcesOf } from './context';
import { coverageRefusal } from './coverage';
import { resolveRegionalScene } from './scene';

/** Ground of the things a plan builds that no pack states: blocks of the std library. */
const SURFACE_BLOCKS = { bridge: 'oak_planks', lamp: 'glowstone' } as const;

interface WorldContent {
  readonly motions: Readonly<
    Record<NonNullable<RegionalDesign['behaviour']>['actor'] | 'flight', readonly string[]>
  >;
}

export const openRegionalWorld = (source: RegionalWorldSource, content: WorldContent) => {
  const world = readRegionalWorld(source);
  const layOut = () => {
    const { input, read, gridOf, compile } = world;
    const layout = world.layOut();
    const scope = world.records();
    const scene = resolveRegionalScene(input, layout, { scope, read, gridOf });
    const warnings = scene.file.quality.warnings.map((message) => ({
      severity: 'warning' as const,
      code: 'art.policy',
      file: input.intent.quality!.packPath,
      message,
    }));
    const plan: typeof layout = { ...layout, warnings: [...layout.warnings, ...warnings] };
    const refused = coverageRefusal(input, plan, scene);
    if (refused) world.refuse(refused);
    const surfaces = { records: scope.records, ...SURFACE_BLOCKS };
    const sources = sourcesOf(input, plan);
    /** The compiled file of an archetype of the plan, and the source it comes from. */
    const objectOf = (id: string) => {
      const found = sources.get(id);
      if (!found) throw new Error(`Regional plan: no source of ${id}`);
      const object = compile(found.file);
      const behaviour = scene.designs.get(id)?.behaviour;
      if (!behaviour) return { file: found.file, object };
      const role = behaviour.flightClearance !== undefined ? 'flight' : behaviour.actor;
      if (object.kind !== 'model') throw new Error('Invalid world actor ' + id);
      const { actions } = worldModelBinding(
        id,
        content.motions[role],
        Object.values(object.product.model.animations),
        ['ambient'],
      );
      return { file: found.file, object, actions };
    };
    const revision = world.dependencies.digest;
    /** `modelAt` compiles the file of a model that stands in a structure. */
    return { input, plan, surfaces, scene, revision, objectOf, modelAt: compile };
  };
  const { name } = world.intent;
  return {
    name,
    inputDigest: world.inputDigest,
    layOut,
    cue: world.cue,
    placeable: world.placeable,
  };
};

export type RegionalWorld = ReturnType<typeof openRegionalWorld>;
