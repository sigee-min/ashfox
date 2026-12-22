import {
  terrainArraysGenerationPayload,
  worldDeliveryGenerationPayload,
  type TerrainArraysDescriptor,
  type WorldDeliveryFileRecord,
  type WorldDeliveryLayout,
} from '../../../library/sdk/spec/worldDelivery';
import { digest, json } from '../shared/digest';

/**
 * Canonical bundle wire contract: the `catalog.json`, `receipt.json`,
 * `current.json`, output `owner.json`, and world `delivery.json` envelopes and digest domains.
 * The compiler, publisher and verifier all read these constants; no other module spells them.
 */
export const BUNDLE_CATALOG = { format: 'ashfox-catalog', version: 1 } as const;
export const BUNDLE_RECEIPT = { format: 'ashfox-build-receipt', version: 1 } as const;
export const BUNDLE_CURRENT = { format: 'ashfox-current', version: 1 } as const;
export const BUNDLE_OUTPUT_OWNER = { format: 'ashfox-output', version: 1 } as const;

/** Domain prefix that separates bundle hashes from every other content digest. */
const BUNDLE_DIGEST_DOMAIN = 'ashfox-bundle:1\n';

/** Content hash of a bundle: the domain-separated digest of its canonical receipt. */
export const bundleHashOf = (receipt: unknown): string =>
  digest(BUNDLE_DIGEST_DOMAIN + json(receipt));

/** Generation digest binding a world `delivery.json` to its layout and entries without self-hashing. */
export const worldDeliveryGenerationOf = (
  id: string,
  layout: WorldDeliveryLayout,
  files: readonly WorldDeliveryFileRecord[],
): string => digest(worldDeliveryGenerationPayload(id, layout, files));

/** Generation digest binding a `terrain-arrays.json` descriptor without self-hashing. */
export const terrainArraysGenerationOf = (
  desc: Omit<TerrainArraysDescriptor, 'generation'>,
): string => digest(terrainArraysGenerationPayload(desc));

/** True when a parsed envelope carries exactly the expected `format` and `version`. */
export const isBundleEnvelope = (
  doc: Readonly<Record<string, unknown>>,
  envelope: { readonly format: string; readonly version: number },
): boolean => doc.format === envelope.format && doc.version === envelope.version;
