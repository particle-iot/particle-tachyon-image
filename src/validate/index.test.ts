import { describe, it, expect } from 'vitest';
import { validateManifest } from './index';
import type { ParticleImageV1, ManifestPartition } from '../manifest/particleImageV1';

function prog(label: string, group: ManifestPartition['group'], slot: ManifestPartition['slot'], guid: string, size = 1024): ManifestPartition {
  return {
    label, lun: 0, slot, role: 'other', group, size, num_partition_sectors: size / 4096, type_guid: guid,
    ops: [{ op: 'program', source: `${label}.img`, payload_sha256: 'deadbeef', uncompressed_size: 512 }],
  };
}

function factory(): ParticleImageV1 {
  return {
    $schema: 'x', schema_version: 1, platform: 'qcm6490', sector_size: 4096,
    format: { kind: 'factory', emittable: ['factory', 'ota-image', 'ota-boot'], slots_present: ['a', 'b'], groups: {} },
    partitions: [
      prog('xbl_a', 'BOOT', 'a', 'G1'), prog('xbl_b', 'BOOT', 'b', 'G2'),
      prog('uefi_a', 'FIRMWARE', 'a', 'G3'), prog('uefi_b', 'FIRMWARE', 'b', 'G4'),
      prog('system_a', 'A', 'a', 'G5', 8192), prog('system_b', 'B', 'b', 'G6', 8192),
      prog('efi_a', 'A', 'a', 'G7'), prog('efi_b', 'B', 'b', 'G8'),
      { label: 'modemst1', lun: 5, slot: 'none', role: 'nvm', group: 'NVM', ops: [{ op: 'erase' }] },
    ],
    signing: { profile: 'none', algorithm: 'ed25519', digest_algorithm: 'sha256', canonicalization: 'jcs' },
  };
}

describe('validateManifest', () => {
  it('passes a well-formed factory image', () => {
    const r = validateManifest(factory(), { zipEntryNames: ['particle-image.json', 'x'] });
    expect(r.ok).toBe(true);
  });

  it('flags a missing slot B peer', () => {
    const m = factory();
    m.partitions = m.partitions.filter((p) => p.label !== 'system_b');
    const r = validateManifest(m);
    expect(r.ok).toBe(false);
    expect(r.checks.find((c) => c.name === 'slot-symmetry')!.errors.join()).toMatch(/system_a.*no slot B peer/);
  });

  it('flags shared A/B type GUID', () => {
    const m = factory();
    m.partitions.find((p) => p.label === 'system_b')!.type_guid = 'G5'; // same as system_a
    const r = validateManifest(m);
    expect(r.checks.find((c) => c.name === 'slot-symmetry')!.ok).toBe(false);
  });

  it('flags an image larger than its partition', () => {
    const m = factory();
    (m.partitions.find((p) => p.label === 'system_a')!.ops[0] as { uncompressed_size?: number }).uncompressed_size = 1 << 30;
    const r = validateManifest(m);
    expect(r.checks.find((c) => c.name === 'sizes-fit')!.ok).toBe(false);
  });

  it('flags a wrong manifest-first entry', () => {
    const r = validateManifest(factory(), { zipEntryNames: ['system_a.img', 'particle-image.json'] });
    expect(r.checks.find((c) => c.name === 'manifest-first')!.ok).toBe(false);
  });

  it('flags missing factory groups', () => {
    const m = factory();
    m.partitions = m.partitions.filter((p) => p.group !== 'NVM');
    const r = validateManifest(m);
    expect(r.checks.find((c) => c.name === 'groups-present')!.ok).toBe(false);
  });

  it('flags a factory_blank-emittable archive that carries no NVM to blank', () => {
    const m = factory();
    m.format.emittable = ['factory', 'factory_blank'];
    m.partitions = m.partitions.filter((p) => p.group !== 'NVM');
    const r = validateManifest(m);
    expect(r.checks.find((c) => c.name === 'emittable')!.ok).toBe(false);
    expect(r.checks.find((c) => c.name === 'emittable')!.errors.join()).toMatch(/factory_blank.*NVM/);
  });
});
