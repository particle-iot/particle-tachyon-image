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

export function sha256(buf: Buffer | Uint8Array): string {
  return createHash('sha256').update(buf).digest('hex');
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
