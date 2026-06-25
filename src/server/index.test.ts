import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { ingestImage, otaViewForSlot } from './index';
import { writeImageZip } from '../zip';
import { signManifest } from '../signing/sign';
import type { ParticleImageV1, ManifestPartition } from '../manifest/particleImageV1';

const dir = mkdtempSync(join(tmpdir(), 'srv-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function prog(label: string, group: ManifestPartition['group'], slot: ManifestPartition['slot'], guid: string): ManifestPartition {
  return {
    label, lun: 0, slot, role: 'system', group, size: 8192, num_partition_sectors: 2, type_guid: guid,
    ops: [{ op: 'program', source: `${label}.img`, payload_sha256: 'h', uncompressed_size: 512 }],
  };
}

function factory(): ParticleImageV1 {
  return {
    $schema: 'x', schema_version: 1, platform: 'qcm6490', sector_size: 4096,
    format: { kind: 'factory', emittable: ['factory', 'ota-image', 'ota-boot'], slots_present: ['a', 'b'],
      groups: { BOOT: ['xbl_a', 'xbl_b'], FIRMWARE: ['uefi_a', 'uefi_b'], A: ['system_a', 'efi_a'], B: ['system_b', 'efi_b'], NVM: ['modemst1'] } },
    partitions: [
      prog('xbl_a', 'BOOT', 'a', 'G1'), prog('xbl_b', 'BOOT', 'b', 'G2'),
      prog('uefi_a', 'FIRMWARE', 'a', 'G3'), prog('uefi_b', 'FIRMWARE', 'b', 'G4'),
      prog('system_a', 'A', 'a', 'G5'), prog('efi_a', 'A', 'a', 'G6'),
      prog('system_b', 'B', 'b', 'G7'), prog('efi_b', 'B', 'b', 'G8'),
      { label: 'modemst1', lun: 5, slot: 'none', role: 'nvm', group: 'NVM', ops: [{ op: 'erase' }] },
    ],
    signing: { profile: 'test', key_id: 'k', algorithm: 'ed25519', digest_algorithm: 'sha256', canonicalization: 'jcs' },
  };
}

describe('server consumer (mock cloud integration)', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');

  it('ingests + validates a signed image and verifies the signature', async () => {
    const m = signManifest(factory(), privateKey);
    const zip = join(dir, 'srv.zip');
    const payloads = m.partitions.flatMap((p) => p.ops.filter((o) => o.op === 'program' && o.source)
      .map((o) => ({ name: (o as { source: string }).source, buffer: Buffer.from(o.op) })));
    await writeImageZip(zip, m, payloads);

    const { report, signatureOk } = await ingestImage(zip, { publicKey });
    expect(signatureOk).toBe(true);
    expect(report.ok).toBe(true);
  });

  it('rejects the signature for the wrong key', async () => {
    const m = signManifest(factory(), privateKey);
    const zip = join(dir, 'srv2.zip');
    await writeImageZip(zip, m, [{ name: 'system_a.img', buffer: Buffer.from('x') }]);
    const other = generateKeyPairSync('ed25519').publicKey;
    const { signatureOk } = await ingestImage(zip, { publicKey: other });
    expect(signatureOk).toBe(false);
  });

  it('serves an OTA view for a slot (manifest subset + payload entries)', () => {
    const view = otaViewForSlot(factory(), 'b');
    expect(view.manifest.partitions.map((p) => p.label).sort()).toEqual(['efi_b', 'system_b']);
    expect(view.entries.sort()).toEqual(['efi_b.img', 'system_b.img']);
  });
});
