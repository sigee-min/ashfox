export const MODEL_AUDIT_GATES = [
  'no_coplanar_overlap',
  'visible_geometry',
  'ground_contact',
  'no_disconnected_floating_parts',
  'no_buried_hidden_cubes',
  'no_overhanging_expression_slots',
  'no_occluded_expression_slots',
  'handheld_grip_alignment',
  'seat_cavity_clearance',
  'door_hinge_flush',
  'articulated_joint_integrity',
  'texture_coverage_complete',
  'anti_noise_coherence',
  'profile_structural_minimum',
] as const;
export type AuditGateId = (typeof MODEL_AUDIT_GATES)[number];
export type AuditWaivers = Readonly<Partial<Record<AuditGateId, string>>>;
