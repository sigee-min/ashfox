import { fail } from './verifyIo';

/** Encoded variants must start with an Ogg page capture pattern. */
export const verifyOggStream = (bytes: Uint8Array): void => {
  if (
    bytes.length < 4 ||
    bytes[0] !== 0x4f ||
    bytes[1] !== 0x67 ||
    bytes[2] !== 0x67 ||
    bytes[3] !== 0x53
  )
    fail('OGG variant missing OggS capture pattern');
};
