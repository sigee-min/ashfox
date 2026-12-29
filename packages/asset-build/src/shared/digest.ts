import {
  canonicalJsonString,
  sha256ByteDigest,
  sha256Digest,
} from '@ashfox/engine-core/exports/digest';

const SHA256_PREFIX_LENGTH = 'sha256:'.length;
const SHA256_HEX = /^[0-9a-f]{64}$/u;
const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** Bare-hex SHA-256 wire digest delegating host dispatch and streaming UTF-8 to `engine-core`. */
export const digest = (value: string | Uint8Array): string =>
  (typeof value === 'string' ? sha256Digest(value) : sha256ByteDigest(value)).slice(
    SHA256_PREFIX_LENGTH,
  );

/** Returns true when `value` is a lowercase 64-character SHA-256 hex digest. */
export const isSha256Hex = (value: unknown): value is string =>
  typeof value === 'string' && SHA256_HEX.test(value);

/** Decodes UTF-8 bytes fail-closed, rejecting invalid sequences and retaining BOMs. */
export const decodeStrictUtf8 = (bytes: Uint8Array): string => STRICT_UTF8_DECODER.decode(bytes);

/** Canonical wire JSON, including the delivery format's trailing newline. */
export const json = (value: unknown): string =>
  `${canonicalJsonString(value, { wireJson: true })}\n`;
