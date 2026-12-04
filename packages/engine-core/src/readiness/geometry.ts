import { CUBE_FACE_DIRECTIONS, PLANE_FACE_DIRECTIONS, type ProjectDocument } from '../model';
import { effectivelyVisibleSceneNodeIds } from '../sceneVisibility';
import type { ProductionReadinessFinding } from './contract';

interface GeometryReadiness {
  readonly findings: readonly ProductionReadinessFinding[];
  /** Visible nodes that are, or have a descendant that is, visible geometry with enabled faces. */
  readonly geometryCarrierIds: ReadonlySet<string>;
  readonly counts: {
    readonly visibleGeometry: number;
    readonly enabledVisibleFaces: number;
    readonly texturedVisibleFaces: number;
    readonly untexturedVisibleFaces: number;
  };
}

const visibleGeometry = (
  document: ProjectDocument,
  visibleNodeIds: ReadonlySet<string>,
): {
  geometryIds: readonly string[];
  textureIds: readonly (string | null)[];
} => {
  const geometryIds: string[] = [];
  const textureIds: (string | null)[] = [];
  for (const node of Object.values(document.scene.nodes)) {
    if (!visibleNodeIds.has(node.id) || node.kind === 'bone' || node.kind === 'locator') continue;
    const dirs = node.kind === 'plane' ? PLANE_FACE_DIRECTIONS : CUBE_FACE_DIRECTIONS;
    const faceMap = node.faces as Readonly<
      Record<string, { enabled: boolean; textureId: string | null }>
    >;
    const enabledFaces = dirs
      .map((direction) => faceMap[direction]!)
      .filter((face) => face.enabled);
    if (enabledFaces.length > 0) geometryIds.push(node.id);
    textureIds.push(...enabledFaces.map((face) => face.textureId));
  }
  return { geometryIds, textureIds };
};

const geometryCarriers = (
  document: ProjectDocument,
  geometryIds: readonly string[],
): ReadonlySet<string> => {
  const carriers = new Set<string>();
  for (const id of geometryIds) {
    let current: string | null = id;
    while (current !== null && !carriers.has(current)) {
      carriers.add(current);
      current = document.scene.nodes[current]?.parentId ?? null;
    }
  }
  return carriers;
};

const geometryFindings = (
  geometryIds: readonly string[],
  faceCount: number,
  untexturedFaceCount: number,
): readonly ProductionReadinessFinding[] => {
  if (geometryIds.length === 0) {
    return [
      {
        code: 'production.geometry_missing',
        severity: 'error',
        message: 'The project has no effectively visible renderable geometry.',
        path: 'scene.nodes',
        fix: 'Compile one complete selected workspace entry.',
      },
    ];
  }
  if (faceCount === 0 || untexturedFaceCount > 0) {
    return [
      {
        code: 'production.texture_coverage_incomplete',
        severity: 'error',
        message:
          `${untexturedFaceCount} of ${faceCount} visible faces do not ` +
          'resolve to a texture asset.',
        path: 'scene.nodes',
        entityIds: geometryIds,
        fix: 'Correct the authored source and bind an explicit material texture.',
      },
    ];
  }
  return [];
};

export const evaluateGeometryReadiness = (document: ProjectDocument): GeometryReadiness => {
  const visibleNodeIds = effectivelyVisibleSceneNodeIds(document);
  const { geometryIds, textureIds } = visibleGeometry(document, visibleNodeIds);
  const texturedVisibleFaces = textureIds.filter(
    (textureId) => textureId !== null && document.textures[textureId] !== undefined,
  ).length;
  const untexturedVisibleFaces = textureIds.length - texturedVisibleFaces;
  return {
    findings: geometryFindings(geometryIds, textureIds.length, untexturedVisibleFaces),
    geometryCarrierIds: geometryCarriers(document, geometryIds),
    counts: {
      visibleGeometry: geometryIds.length,
      enabledVisibleFaces: textureIds.length,
      texturedVisibleFaces,
      untexturedVisibleFaces,
    },
  };
};
