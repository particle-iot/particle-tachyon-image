import { describe, it, expect } from 'vitest';
import { decodeSparse, sparseToRaw, isSparse, SPARSE_MAGIC } from './decode';
import { PayloadHasher, sha256 } from '../hash';

/** Build a minimal Android sparse image: one RAW, one DONT_CARE, one zero-FILL. */
function makeSparse(blockSize: number): { sparse: Buffer; raw: Buffer } {
  const rawBlock = Buffer.alloc(blockSize, 0xab); // 1 block of 0xAB
  const fileHdr = Buffer.alloc(28);
  fileHdr.writeUInt32LE(SPARSE_MAGIC, 0);
  fileHdr.writeUInt16LE(1, 4); // major
  fileHdr.writeUInt16LE(0, 6); // minor
  fileHdr.writeUInt16LE(28, 8); // file hdr size
  fileHdr.writeUInt16LE(12, 10); // chunk hdr size
  fileHdr.writeUInt32LE(blockSize, 12);
  fileHdr.writeUInt32LE(3, 16); // total blocks (1 raw + 1 dontcare + 1 fill)
  fileHdr.writeUInt32LE(3, 20); // total chunks
  // checksum @24 left zero

  const rawHdr = Buffer.alloc(12);
  rawHdr.writeUInt16LE(0xcac1, 0); // RAW
  rawHdr.writeUInt32LE(1, 4); // 1 block
  rawHdr.writeUInt32LE(12 + blockSize, 8);

  const dcHdr = Buffer.alloc(12);
  dcHdr.writeUInt16LE(0xcac3, 0); // DONT_CARE
  dcHdr.writeUInt32LE(1, 4);
  dcHdr.writeUInt32LE(12, 8);

  const fillHdr = Buffer.alloc(12);
  fillHdr.writeUInt16LE(0xcac2, 0); // FILL
  fillHdr.writeUInt32LE(1, 4);
  fillHdr.writeUInt32LE(12 + 4, 8);
  const fillVal = Buffer.alloc(4, 0x00); // zero fill -> hole

  const sparse = Buffer.concat([fileHdr, rawHdr, rawBlock, dcHdr, fillHdr, fillVal]);
  const raw = Buffer.concat([rawBlock, Buffer.alloc(blockSize), Buffer.alloc(blockSize)]);
  return { sparse, raw };
}

describe('sparse decode', () => {
  const { sparse, raw } = makeSparse(4096);

  it('detects sparse magic', () => {
    expect(isSparse(sparse)).toBe(true);
    expect(isSparse(Buffer.from('hello'))).toBe(false);
  });

  it('expands to the correct raw image (holes as zeros)', () => {
    expect(sparseToRaw(sparse).equals(raw)).toBe(true);
  });

  it('emits data + skip ops in order', () => {
    const ops = [...decodeSparse(sparse)];
    expect(ops[0]).toMatchObject({ kind: 'data' });
    expect(ops[1]).toMatchObject({ kind: 'skip', length: 4096 });
    expect(ops[2]).toMatchObject({ kind: 'skip', length: 4096 });
  });

  it('PayloadHasher over the op stream equals sha256 of the full expansion', () => {
    const ph = new PayloadHasher();
    for (const op of decodeSparse(sparse)) {
      if (op.kind === 'data') ph.update(op.data);
      else ph.skip(op.length);
    }
    expect(ph.digest()).toBe(sha256(raw));
  });

  it('passes through a raw (non-sparse) buffer unchanged', () => {
    const r = Buffer.from('not sparse data');
    expect(sparseToRaw(r).equals(r)).toBe(true);
  });
});
