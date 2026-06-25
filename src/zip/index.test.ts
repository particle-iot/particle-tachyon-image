import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeImageZip, listImageZip, readManifestFromZip } from './index';
import { signManifest } from '../signing/sign';
import { generateKeyPairSync } from 'node:crypto';
import type { ParticleImageV1 } from '../manifest/particleImageV1';

const dir = mkdtempSync(join(tmpdir(), 'ptimg-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function manifest(): ParticleImageV1 {
  return {
    $schema: 'x', schema_version: 1, platform: 'qcm6490', sector_size: 4096,
    format: { kind: 'factory', emittable: ['factory'], slots_present: ['a', 'b'], groups: {} },
    partitions: [
      { label: 'system_a', lun: 0, slot: 'a', role: 'system', group: 'A', ops: [{ op: 'program', source: 'system_a.img' }] },
      { label: 'efi_a', lun: 0, slot: 'a', role: 'efi', group: 'A', ops: [{ op: 'program', source: 'efi_a.img' }] },
    ],
    signing: { profile: 'test', algorithm: 'ed25519', digest_algorithm: 'sha256', canonicalization: 'jcs' },
  };
}

describe('image zip (manifest-first)', () => {
  it('writes manifest first, then payloads in order; reads them back', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const m = signManifest(manifest(), privateKey);
    const zipPath = join(dir, 'img.zip');
    await writeImageZip(zipPath, m, [
      { name: 'system_a.img', buffer: Buffer.from('SYSTEM') },
      { name: 'efi_a.img', buffer: Buffer.from('EFI') },
    ]);

    const entries = await listImageZip(zipPath);
    expect(entries[0].name).toBe('particle-image.json');
    expect(entries.map((e) => e.name)).toEqual(['particle-image.json', 'system_a.img', 'efi_a.img']);

    const read = await readManifestFromZip(zipPath);
    expect(read.partitions.map((p) => p.label)).toEqual(['system_a', 'efi_a']);
    // signature survives the round-trip and still verifies
    const { verifyManifest } = await import('../signing/sign');
    expect(verifyManifest(read, publicKey)).toBe(true);
  });
});
