/**
 * Android sparse image decoder. Yields an ordered op stream so a writer can
 * stream straight to a block device (seek past holes) and a hasher can count
 * holes as zeros — without ever materializing the whole expanded image.
 *
 * Reference (not a dependency): AOSP libsparse sparse_format.h.
 */
export const SPARSE_MAGIC = 0xed26ff3a;

const CHUNK_RAW = 0xcac1;
const CHUNK_FILL = 0xcac2;
const CHUNK_DONT_CARE = 0xcac3;
const CHUNK_CRC32 = 0xcac4;

export type SparseOp =
  | { kind: 'data'; data: Buffer } // write these bytes
  | { kind: 'skip'; length: number }; // advance output by length (hole / zeros)

export interface SparseHeader {
  blockSize: number;
  totalBlocks: number;
  totalChunks: number;
}

export function isSparse(buf: Buffer): boolean {
  return buf.length >= 4 && buf.readUInt32LE(0) === SPARSE_MAGIC;
}

export function readSparseHeader(buf: Buffer): SparseHeader {
  if (!isSparse(buf)) throw new Error('not a sparse image (bad magic)');
  const fileHdrSize = buf.readUInt16LE(8);
  const blockSize = buf.readUInt32LE(12);
  const totalBlocks = buf.readUInt32LE(16);
  const totalChunks = buf.readUInt32LE(20);
  if (fileHdrSize < 28) throw new Error('sparse: short file header');
  return { blockSize, totalBlocks, totalChunks };
}

/**
 * Decode a sparse image buffer into an ordered op stream.
 * FILL is expanded into data (the fill word repeated); DONT_CARE becomes skip.
 */
export function* decodeSparse(buf: Buffer): Generator<SparseOp, void, unknown> {
  if (!isSparse(buf)) {
    // already raw
    yield { kind: 'data', data: buf };
    return;
  }
  const fileHdrSize = buf.readUInt16LE(8);
  const chunkHdrSize = buf.readUInt16LE(10);
  const blockSize = buf.readUInt32LE(12);
  const totalChunks = buf.readUInt32LE(20);

  let off = fileHdrSize;
  for (let i = 0; i < totalChunks; i++) {
    const chunkType = buf.readUInt16LE(off);
    const chunkBlocks = buf.readUInt32LE(off + 4);
    const totalSz = buf.readUInt32LE(off + 8);
    const dataOff = off + chunkHdrSize;
    const dataLen = totalSz - chunkHdrSize;
    const outBytes = chunkBlocks * blockSize;

    switch (chunkType) {
      case CHUNK_RAW:
        yield { kind: 'data', data: buf.subarray(dataOff, dataOff + outBytes) };
        break;
      case CHUNK_FILL: {
        const fill = buf.subarray(dataOff, dataOff + 4);
        if (fill.readUInt32LE(0) === 0) {
          yield { kind: 'skip', length: outBytes }; // zero fill == hole
        } else {
          const out = Buffer.allocUnsafe(outBytes);
          for (let p = 0; p < outBytes; p += 4) fill.copy(out, p);
          yield { kind: 'data', data: out };
        }
        break;
      }
      case CHUNK_DONT_CARE:
        yield { kind: 'skip', length: outBytes };
        break;
      case CHUNK_CRC32:
        break; // metadata only
      default:
        throw new Error(`sparse: unknown chunk type 0x${chunkType.toString(16)}`);
    }
    off = dataOff + dataLen;
  }
}

/** Expand a sparse image to its full raw buffer (holes become zeros). Tests/small images only. */
export function sparseToRaw(buf: Buffer): Buffer {
  const parts: Buffer[] = [];
  for (const op of decodeSparse(buf)) {
    parts.push(op.kind === 'data' ? op.data : Buffer.alloc(op.length));
  }
  return Buffer.concat(parts);
}
