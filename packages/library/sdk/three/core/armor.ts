import * as THREE from 'three';
import { EQUIP_ALIGNMENT_ANCHORS } from '../../spec/runtime';
import type { AshfoxArmorMeta, AshfoxRigMeta } from './types';

type AshfoxEquipErrorCode =
  | 'equip.unknown-socket'
  | 'equip.rig-mismatch'
  | 'equip.slot-mismatch'
  | 'equip.missing-host-rig'
  | 'equip.malformed-armor'
  | 'equip.disposed';

interface AshfoxEquipErrorDetails {
  readonly socket: string;
  readonly hostRig?: string;
  readonly expectedRig?: string;
  readonly expectedSlot?: string;
}

export class AshfoxEquipError extends Error {
  readonly code: AshfoxEquipErrorCode;
  readonly socket: string;
  readonly hostRig?: string;
  readonly expectedRig?: string;
  readonly expectedSlot?: string;

  constructor(code: AshfoxEquipErrorCode, message: string, details: AshfoxEquipErrorDetails) {
    super(message);
    this.name = 'AshfoxEquipError';
    this.code = code;
    this.socket = details.socket;
    this.hostRig = details.hostRig;
    this.expectedRig = details.expectedRig;
    this.expectedSlot = details.expectedSlot;
  }
}

export function readAshfoxRigMeta(
  root: THREE.Object3D,
  fallback?: AshfoxRigMeta,
): AshfoxRigMeta | undefined {
  const raw = (root.userData as { ashfox?: { rig?: unknown } } | undefined)?.ashfox?.rig;
  if (raw && typeof raw === 'object') {
    const rec = raw as { contract?: unknown; slots?: unknown };
    if (typeof rec.contract === 'string' && rec.contract.length > 0 && Array.isArray(rec.slots)) {
      return {
        contract: rec.contract,
        slots: rec.slots.filter((s): s is string => typeof s === 'string'),
      };
    }
  }
  return fallback;
}

function parseArmorMetaRecord(raw: unknown, socket: string, source: string): AshfoxArmorMeta {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AshfoxEquipError(
      'equip.malformed-armor',
      `Malformed ${source} metadata on socket "${socket}": expected an object with rig, slot, and finite clearanceU.`,
      { socket },
    );
  }
  const rec = raw as { rig?: unknown; slot?: unknown; clearanceU?: unknown; setId?: unknown };
  const validRig = typeof rec.rig === 'string' && rec.rig.length > 0;
  const validSlot = typeof rec.slot === 'string' && rec.slot.length > 0;
  const validClearance = typeof rec.clearanceU === 'number' && Number.isFinite(rec.clearanceU);
  const validSetId =
    rec.setId === undefined || (typeof rec.setId === 'string' && rec.setId.length > 0);
  if (!validRig || !validSlot || !validClearance || !validSetId) {
    throw new AshfoxEquipError(
      'equip.malformed-armor',
      `Malformed ${source} metadata on socket "${socket}": rig and slot must be nonempty strings and clearanceU must be finite.`,
      { socket },
    );
  }
  return {
    rig: rec.rig as string,
    slot: rec.slot as string,
    clearanceU: rec.clearanceU as number,
    ...(rec.setId !== undefined ? { setId: rec.setId as string } : {}),
  };
}

export function readAshfoxArmorMeta(
  root: THREE.Object3D,
  fallback?: AshfoxArmorMeta,
  socket = '',
): AshfoxArmorMeta | undefined {
  const ashfox = (root.userData as { ashfox?: unknown } | undefined)?.ashfox;
  if (
    ashfox &&
    typeof ashfox === 'object' &&
    Object.prototype.hasOwnProperty.call(ashfox, 'armor')
  ) {
    const raw = (ashfox as { armor?: unknown }).armor;
    if (raw !== undefined) return parseArmorMetaRecord(raw, socket, 'userData.ashfox.armor');
  }
  return fallback !== undefined
    ? parseArmorMetaRecord(fallback, socket, 'manifest armor')
    : undefined;
}

export function isArmorEquippedEntry(
  socket: string,
  childRoot: THREE.Object3D,
  childArmorFallback?: AshfoxArmorMeta,
): boolean {
  if (socket === 'main_hand' || socket === 'off_hand') return false;
  return (
    socket.startsWith('armor_') || readAshfoxArmorMeta(childRoot, childArmorFallback) !== undefined
  );
}

/**
 * Resolves `anchor_<socket>` on the host and validates armor rig/slot metadata fail-closed.
 * Shared SSOT used by both `AshfoxActor.equip` / `equipArmorSet` and `render-core` preview binding.
 */
export function validateEquipBinding(
  hostAnchors: Readonly<Record<string, THREE.Object3D>>,
  hostRig: AshfoxRigMeta | undefined,
  socket: string,
  childArmor: AshfoxArmorMeta | undefined,
): THREE.Object3D {
  const mount = Object.hasOwn(hostAnchors, socket) ? hostAnchors[socket] : undefined;
  if (!mount) {
    throw new AshfoxEquipError(
      'equip.unknown-socket',
      `Unknown socket "${socket}": the rig declares no anchor or socket with that id.`,
      { socket, hostRig: hostRig?.contract },
    );
  }
  if (!childArmor) return mount;
  const hostContract = hostRig?.contract;
  if (!hostContract) {
    throw new AshfoxEquipError(
      'equip.missing-host-rig',
      `Cannot equip armor for rig "${childArmor.rig}" onto socket "${socket}": host actor declares no rig contract.`,
      { socket, expectedRig: childArmor.rig, expectedSlot: childArmor.slot },
    );
  }
  if (hostContract !== childArmor.rig) {
    throw new AshfoxEquipError(
      'equip.rig-mismatch',
      `Armor rig mismatch on socket "${socket}": piece targets "${childArmor.rig}", but host rig is "${hostContract}".`,
      {
        socket,
        hostRig: hostContract,
        expectedRig: childArmor.rig,
        expectedSlot: childArmor.slot,
      },
    );
  }
  if (socket !== childArmor.slot) {
    throw new AshfoxEquipError(
      'equip.slot-mismatch',
      `Armor slot mismatch: piece is authored for "${childArmor.slot}", cannot equip onto "${socket}".`,
      {
        socket,
        hostRig: hostContract,
        expectedRig: childArmor.rig,
        expectedSlot: childArmor.slot,
      },
    );
  }
  return mount;
}

const ALIGN_INV_ROOT = new THREE.Matrix4();
const ALIGN_REL = new THREE.Matrix4();

/**
 * Aligns a child equipment root under `anchor_<socket>` in bone-local coordinates so the child's
 * `anchor_mount` (falling back to `anchor_grip` for weapons, or identity if neither exists)
 * coincides with the host socket origin and orientation.
 */
export function alignEquipNodeToMount(
  childRoot: THREE.Object3D,
  childAnchors: Readonly<Record<string, THREE.Object3D>>,
): void {
  childRoot.position.set(0, 0, 0);
  childRoot.quaternion.identity();
  childRoot.scale.set(1, 1, 1);
  let anchor: THREE.Object3D | undefined;
  for (const key of EQUIP_ALIGNMENT_ANCHORS) {
    if (Object.hasOwn(childAnchors, key) && childAnchors[key]) {
      anchor = childAnchors[key];
      break;
    }
  }
  if (!anchor) {
    childRoot.updateMatrixWorld(true);
    return;
  }
  childRoot.updateMatrixWorld(true);
  ALIGN_INV_ROOT.copy(childRoot.matrixWorld).invert();
  ALIGN_REL.multiplyMatrices(ALIGN_INV_ROOT, anchor.matrixWorld);
  ALIGN_REL.invert().decompose(childRoot.position, childRoot.quaternion, childRoot.scale);
  childRoot.updateMatrixWorld(true);
}
