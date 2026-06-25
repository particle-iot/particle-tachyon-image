/**
 * Hashing shared by emitter, validator, device writer, and delta compare.
 *
 * - `sha256(buf)` — integrity of a (possibly compressed) zip entry.
 * - `PayloadHasher` — `payload_sha256` of the fully-EXPANDED raw partition
 *   image: the writer feeds real data via `update()` and signals sparse holes
 *   via `skip(len)` (hashed as zeros). This must match exactly between the
 *   composer (which expands the image to hash it) and the device (which reads
 *   the block device back), so both count holes as zero bytes.
 */
import { createHash, Hash } from 'node:crypto';
import { openSync, readSync, closeSync, fstatSync } from 'node:fs';

export function sha256(buf: Buffer | Uint8Array): string {
  return createHash('sha256').update(buf).digest('hex');
}

/**
 * sha256 of a file via chunked synchronous reads — handles files larger than
 * the 2 GiB Buffer limit that defeats readFileSync (real system images are
 * multi-GB). Returns the hash and the byte size.
 */
export function hashFileSync(path: string, chunkSize = 8 * 1024 * 1024): { sha256: string; size: number } {
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    const h = createHash('sha256');
    const buf = Buffer.allocUnsafe(chunkSize);
    let bytesRead: number;
    while ((bytesRead = readSync(fd, buf, 0, buf.length, null)) > 0) {
      h.update(buf.subarray(0, bytesRead));
    }
    return { sha256: h.digest('hex'), size };
  } finally {
    closeSync(fd);
  }
}

/** Read the first `n` bytes of a file without loading the whole thing. */
export function peekFileSync(path: string, n: number): Buffer {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(n);
    const read = readSync(fd, buf, 0, n, 0);
    return buf.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

const ZERO_CHUNK = Buffer.alloc(64 * 1024); // reused zero buffer for skip()

export class PayloadHasher {
  private h: Hash = createHash('sha256');

  update(buf: Buffer | Uint8Array): this {
    this.h.update(buf);
    return this;
  }

  /** Hash `len` zero bytes (a sparse DONT_CARE hole) without allocating it. */
  skip(len: number): this {
    let remaining = len;
    while (remaining > 0) {
      const n = Math.min(remaining, ZERO_CHUNK.length);
      this.h.update(n === ZERO_CHUNK.length ? ZERO_CHUNK : ZERO_CHUNK.subarray(0, n));
      remaining -= n;
    }
    return this;
  }

  digest(): string {
    return this.h.digest('hex');
  }
}
