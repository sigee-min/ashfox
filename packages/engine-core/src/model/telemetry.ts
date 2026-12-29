import { scale3 } from '../math/vec3';
import type { Vec3 } from './identity';
import type { AuditWaivers } from '../audit/gates';
import type { SocketRole } from './joint';

export interface ChartAuthoringTelemetry {
  readonly id: string;
  readonly layout: 'box' | 'flat';
  readonly visibleTexels: number;
  readonly authoredDeltaTexels: number;
  readonly aoTexels: number;
  readonly protectedTexels: number;
  readonly tonalArea: number;
  readonly distinctRoles: number;
  readonly faceSymmetry: Readonly<Record<string, number>>;
}

export interface TextureAuthoringTelemetry {
  readonly textureId: string;
  readonly tone: 'none' | 'voxel' | 'painterly';
  readonly charts: readonly ChartAuthoringTelemetry[];
}

interface SocketAuthoringTelemetry {
  readonly role?: SocketRole;
  readonly boneId: string;
  readonly fromPort: string;
  readonly toPort: string;
}

interface AnchorAuthoringTelemetry {
  readonly role?: 'seat';
  readonly id: string;
  readonly jointId: string;
  readonly offset: readonly [number, number, number];
}

export interface RigSocketAuthoringTelemetry {
  readonly capacity?: 'one' | 'many';
  readonly clearance?: Readonly<{ clearanceMin: Vec3; clearanceMax: Vec3 }>;
  readonly bounds?: Readonly<{ boundsMin: Vec3; boundsMax: Vec3 }>;
  readonly mirror?: boolean;
  readonly assist?: string;
  readonly links?: readonly string[];
  readonly role?: SocketRole;
  readonly id: string;
  readonly contract: string;
  readonly jointId: string;
  readonly origin: readonly [number, number, number];
  readonly xAxis?: readonly [number, number, number];
  readonly upAxis?: readonly [number, number, number];
  readonly zAxis?: readonly [number, number, number];
}

// glTF stores the reflected X axis in scale, leaving a proper rotation.
export const rigSocketBasis = ({
  xAxis = [1, 0, 0],
  upAxis = [0, 1, 0],
  zAxis = [0, 0, 1],
  mirror,
}: RigSocketAuthoringTelemetry): readonly [Vec3, Vec3, Vec3] => [
  mirror ? scale3(xAxis, -1) : xAxis,
  upAxis,
  zAxis,
];

export const rigSocketProps = ({
  contract,
  role,
  assist,
  links,
  capacity,
  clearance,
  bounds,
}: RigSocketAuthoringTelemetry) => ({
  capacity: capacity ?? 'one',
  ...clearance,
  ...bounds,
  ...(assist && { assist }),
  ...(links && { root: links[0]!, bend: links[1]!, end: links[2]! }),
  contract,
  ...(role && { role }),
});

interface GripFrameTelemetry {
  readonly origin: readonly [number, number, number];
  readonly normal: readonly [number, number, number];
}

export interface AssetAuthoringTelemetry {
  readonly waivers?: AuditWaivers;
  readonly textures: Readonly<Record<string, TextureAuthoringTelemetry>>;
  readonly armor?: boolean;
  readonly rigContract?: string;
  readonly sockets?: readonly SocketAuthoringTelemetry[];
  readonly anchors?: readonly AnchorAuthoringTelemetry[];
  readonly rigSockets?: readonly RigSocketAuthoringTelemetry[];
  readonly spaces?: readonly import('../../../library/sdk/spec/gameNested').GameSpace[];
  readonly grip?: GripFrameTelemetry;
}
