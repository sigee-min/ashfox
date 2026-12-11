import {
  assertNonUniformIkPlanted,
  assertPlantedInExportSpace,
  joint,
  legClip,
  track,
} from './rigscalefixture';

// 6. IK under authored rest scale 2: limb reach is 4 world units, not the unscaled 2.
assertPlantedInExportSpace(
  legClip(
    'ik_rest_scale',
    [2, 2, 2],
    [
      track('hip', 'position', [
        [0, [0, 0, 0]],
        [1, [0, 0, 0.5]],
      ]),
    ],
  ),
  () => 2,
);

// 7. IK under animated uniform parent scale: segment lengths follow the sampled scale.
assertPlantedInExportSpace(
  legClip(
    'ik_animated_scale',
    [1, 1, 1],
    [
      track('hip', 'scale', [
        [0, [2, 2, 2]],
        [1, [2.5, 2.5, 2.5]],
      ]),
    ],
  ),
  (t) => 2 + 0.5 * t,
);

// 7b. Non-uniform rotated ancestor + sheared parent chain (`root` non-uniform scale -> `hip` rotated).
assertNonUniformIkPlanted(
  {
    id: 'ik_nonuniform_sheared_ancestor',
    name: 'ik_nonuniform_sheared_ancestor',
    duration: 1,
    fps: 20,
    loop: 'once',
    rig: {
      joints: [
        joint('root', null, [0, 0, 0], [1.8, 1.4, 0.8]),
        joint('hip', 'root', [0, 1.65, 0], [1.1, 1.0, 1.2]),
        joint('thigh', 'hip', [0.2, 0, 0]),
        joint('shin', 'thigh', [0, -1, 0]),
        joint('foot', 'shin', [0, -1, 0]),
      ],
      ikLimbs: [
        {
          id: 'leg',
          chain: ['thigh', 'shin'],
          endEffectorId: 'foot',
          pole: [0, 0, 1],
          ground: 0,
          footLockWindows: [{ start: 0, end: 1 }],
        },
      ],
    },
    layers: [
      {
        id: 'base',
        mode: 'base',
        tracks: [
          track('hip', 'rotation', [
            [0, [0, 25, 10]],
            [1, [8, 40, -5]],
          ]),
          track('hip', 'position', [
            [0, [0, 0, 0]],
            [1, [0.15, 0, 0.25]],
          ]),
        ],
      },
    ],
  },
  [0, 0, 1],
);

// 7c. IK with non-uniform scale on thigh, shin AND animated rotated non-uniform hip.
assertNonUniformIkPlanted(
  {
    id: 'ik_nonuniform_limb_and_ancestor',
    name: 'ik_nonuniform_limb_and_ancestor',
    duration: 1,
    fps: 20,
    loop: 'once',
    rig: {
      joints: [
        joint('hip', null, [0, 2.35, 0], [1.6, 1.2, 0.9]),
        joint('thigh', 'hip', [0.25, 0, 0], [1.4, 1.1, 0.85]),
        joint('shin', 'thigh', [0, -1, 0], [0.9, 1.3, 1.1]),
        joint('foot', 'shin', [0, -1, 0]),
      ],
      ikLimbs: [
        {
          id: 'leg',
          chain: ['thigh', 'shin'],
          endEffectorId: 'foot',
          pole: [0, 0, 1],
          ground: 0,
          footLockWindows: [{ start: 0, end: 1 }],
        },
      ],
    },
    layers: [
      {
        id: 'base',
        mode: 'base',
        tracks: [
          track('hip', 'scale', [
            [0, [1.6, 1.2, 0.9]],
            [1, [1.9, 1.4, 1.1]],
          ]),
          track('hip', 'rotation', [
            [0, [5, 20, -10]],
            [1, [-5, 30, 5]],
          ]),
          track('hip', 'position', [
            [0, [0, 0, 0]],
            [1, [0.1, 0, 0.25]],
          ]),
        ],
      },
    ],
  },
  [0, 0, 1],
);

// 7d. Non-uniform upper limb with stretch axis outside the rest-selected bend plane:
// identity parent, unit -Y offsets, upper scale [1,1,4], pole +X, ground target 3u below hip.
// The XY rest bend plane has max reach 2, but rotating lower toward Z reaches 3u while twisting knee to +X.
assertNonUniformIkPlanted(
  {
    id: 'ik_nonuniform_out_of_plane_stretch',
    name: 'ik_nonuniform_out_of_plane_stretch',
    duration: 1,
    fps: 20,
    loop: 'once',
    rig: {
      joints: [
        joint('hip', null, [0, 3, 0]),
        joint('thigh', 'hip', [0, 0, 0], [1, 1, 4]),
        joint('shin', 'thigh', [0, -1, 0]),
        joint('foot', 'shin', [0, -1, 0]),
      ],
      ikLimbs: [
        {
          id: 'leg',
          chain: ['thigh', 'shin'],
          endEffectorId: 'foot',
          pole: [1, 0, 0],
          ground: 0,
          footLockWindows: [{ start: 0, end: 1 }],
        },
      ],
    },
    layers: [
      {
        id: 'base',
        mode: 'base',
        tracks: [
          track('hip', 'position', [
            [0, [0, 0, 0]],
            [1, [0, 0, 0.25]],
          ]),
        ],
      },
    ],
  },
  [1, 0, 0],
);
