import { digest, json } from '../shared/digest';

/**
 * Canonical bundle wire contract: the `catalog.json`, `receipt.json`,
 * `current.json` and output `owner.json` envelopes and the bundle-hash digest domain. The compiler,
 * publisher and verifier all read these constants; no other module spells them.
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

/** True when a parsed envelope carries exactly the expected `format` and `version`. */
export const isBundleEnvelope = (
  doc: Readonly<Record<string, unknown>>,
  envelope: { readonly format: string; readonly version: number },
): boolean => doc.format === envelope.format && doc.version === envelope.version;
