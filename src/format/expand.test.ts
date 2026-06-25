import { describe, it, expect } from 'vitest';
import { expand } from './expand';
import type { ParticleImageV1, ManifestPartition } from '../manifest/particleImageV1';

function p(label: string, group: ManifestPartition['group'], slot: ManifestPartition['slot']): ManifestPartition {
  return { label, lun: 0, slot, role: 'other', group, ops: [{ op: 'program', source: `${label}.img` }] };
}

function manifest(): ParticleImageV1 {
  return {
    $schema: 'x', schema_version: 1, platform: 'qcm6490', sector_size: 4096,
    format: { kind: 'factory', emittable: ['factory', 'ota-image', 'ota-boot'], slots_present: ['a', 'b'], groups: {} },
    partitions: [
      p('xbl_a', 'BOOT', 'a'), p('xbl_b', 'BOOT', 'b'),
      p('uefi_a', 'FIRMWARE', 'a'), p('uefi_b', 'FIRMWARE', 'b'),
      p('system_a', 'A', 'a'), p('efi_a', 'A', 'a'),
      p('system_b', 'B', 'b'), p('efi_b', 'B', 'b'),
      p('userdata', 'USER', 'none'),
    ],
    signing: { profile: 'test', algorithm: 'ed25519', digest_algorithm: 'sha256', canonicalization: 'jcs' },
  };
}

const labels = (m: ParticleImageV1) => m.partitions.map((x) => x.label).sort();

describe('format expand', () => {
  it('factory keeps everything', () => {
    expect(expand(manifest(), { kind: 'factory' }).partitions.length).toBe(9);
  });

  it('ota-image slot a = only system_a + efi_a', () => {
    expect(labels(expand(manifest(), { kind: 'ota-image', slot: 'a' }))).toEqual(['efi_a', 'system_a']);
  });

  it('ota-image slot b = only system_b + efi_b', () => {
    expect(labels(expand(manifest(), { kind: 'ota-image', slot: 'b' }))).toEqual(['efi_b', 'system_b']);
  });

  it('ota-boot a = all boot+firmware + slot a OS, no userdata by default', () => {
    expect(labels(expand(manifest(), { kind: 'ota-boot', slot: 'a' })))
      .toEqual(['efi_a', 'system_a', 'uefi_a', 'uefi_b', 'xbl_a', 'xbl_b']);
  });

  it('ota-boot a +userdata includes USER', () => {
    expect(labels(expand(manifest(), { kind: 'ota-boot', slot: 'a', includeUserdata: true })))
      .toContain('userdata');
  });

  it('requires a slot for ota-image', () => {
    expect(() => expand(manifest(), { kind: 'ota-image' })).toThrow(/requires --slot/);
  });

  it('rejects a format the archive cannot emit', () => {
    const m = manifest();
    m.format.emittable = ['factory'];
    expect(() => expand(m, { kind: 'ota-image', slot: 'a' })).toThrow(/cannot emit/);
  });
});
