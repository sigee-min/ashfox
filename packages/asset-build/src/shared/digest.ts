import {
  canonicalJsonString,
  sha256ByteDigest,
  sha256Digest,
} from '@ashfox/engine-core/exports/nonWorld';

const SHA256_PREFIX_LENGTH = 'sha256:'.length;

/** Bare-hex SHA-256 wire digest delegating host dispatch and streaming UTF-8 to `engine-core`. */
export const digest = (value: string | Uint8Array): string =>
  (typeof value === 'string' ? sha256Digest(value) : sha256ByteDigest(value)).slice(
    SHA256_PREFIX_LENGTH,
  );

/** Canonical wire JSON, including the delivery format's trailing newline. */
export const json = (value: unknown): string =>
  `${canonicalJsonString(value, { wireJson: true })}\n`;
