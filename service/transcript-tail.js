// transcript-tail.js — read only the end of a transcript file
//
// A long-lived session's transcript runs to over a hundred megabytes; reading
// and decoding all of it would hold up every other request.

import { open } from 'fs/promises';

// How much of the end of a transcript is read, in steps: a turn nearly always
// starts within the first.
export const TAIL_STEPS = [2 * 1024 * 1024, 16 * 1024 * 1024, 64 * 1024 * 1024];

/**
 * The last `bytes` of a file as text, from the first whole line in them.
 * { raw, whole }: whole is true when that is the entire file.
 */
export async function readTail(path, bytes) {
  const fh = await open(path, 'r');
  try {
    const { size } = await fh.stat();
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, size - len);
    const text = buf.toString('utf8');
    if (len === size) return { raw: text, whole: true };
    const cut = text.indexOf('\n');
    return { raw: cut === -1 ? '' : text.slice(cut + 1), whole: false };
  } finally {
    await fh.close();
  }
}
