import { describe, it, expect } from 'vitest';
import { expand, eraseSlotView } from './expand';
import type { ParticleImageV1, ManifestPartition } from '../manifest/particleImageV1';

function p(label: string, group: ManifestPartition['group'], slot: ManifestPartition['slot']): ManifestPartition {
  return { label, lun: 0, slot, role: 'other', group, ops: [{ op: 'program', source: `${label}.img` }] };
}

function manifest(): ParticleImageV1 {
  return {
    $schema: 'x', schema_version: 1, platform: 'qcm6490', sector_size: 4096,
    format: { kind: 'factory', emittable: ['factory', 'factory_blank', 'ota-image', 'ota-boot'], slots_present: ['a', 'b'], groups: {} },
    partitions: [
      p('xbl_a', 'BOOT', 'a'), p('xbl_b', 'BOOT', 'b'),
      p('uefi_a', 'FIRMWARE', 'a'), p('uefi_b', 'FIRMWARE', 'b'),
      p('system_a', 'A', 'a'), p('efi_a', 'A', 'a'),
      p('system_b', 'B', 'b'), p('efi_b', 'B', 'b'),
      p('userdata', 'USER', 'none'),
      // NVM partitions arrive with a destructive op (e.g. an erase in the source)
      { label: 'modemst1', lun: 5, slot: 'none', role: 'nvm', group: 'NVM', ops: [{ op: 'erase' }] },
      { label: 'nvdata1', lun: 5, slot: 'none', role: 'nvm', group: 'NVM', ops: [{ op: 'program', source: 'nvdata1.bin' }] },
    ],
    signing: { profile: 'test', algorithm: 'ed25519', digest_algorithm: 'sha256', canonicalization: 'jcs' },
  };
}

const labels = (m: ParticleImageV1) => m.partitions.map((x) => x.label).sort();

const opsOf = (m: ParticleImageV1, label: string) =>
  m.partitions.find((p) => p.label === label)!.ops;

describe('format expand', () => {
  it('factory keeps every partition', () => {
    expect(expand(manifest(), { kind: 'factory' }).partitions.length).toBe(11);
  });

  it('factory preserves NV: strips destructive ops from NVM partitions', () => {
    const m = expand(manifest(), { kind: 'factory' });
    expect(opsOf(m, 'modemst1')).toEqual([]); // erase stripped
    expect(opsOf(m, 'nvdata1')).toEqual([]); // program stripped
    // non-NVM partitions are untouched
    expect(opsOf(m, 'system_a')).toEqual([{ op: 'program', source: 'system_a.img' }]);
  });

  it('factory_blank keeps all partitions and blanks NV with an erase', () => {
    const m = expand(manifest(), { kind: 'factory_blank' });
    expect(m.partitions.length).toBe(11);
    expect(opsOf(m, 'modemst1')).toEqual([{ op: 'erase' }]);
    expect(opsOf(m, 'nvdata1').some((o) => o.op === 'erase')).toBe(true);
  });

  it('factory_blank needs no slot', () => {
    expect(() => expand(manifest(), { kind: 'factory_blank' })).not.toThrow();
  });

  it('factory programs slot A and erases the slot-B copies', () => {
    const m = expand(manifest(), { kind: 'factory' });
    expect(opsOf(m, 'system_a')).toEqual([{ op: 'program', source: 'system_a.img' }]);
    expect(opsOf(m, 'system_b')).toEqual([{ op: 'erase' }]);
    expect(opsOf(m, 'xbl_b')).toEqual([{ op: 'erase' }]);
    expect(opsOf(m, 'uefi_b')).toEqual([{ op: 'erase' }]);
  });

  it('factory leaves a RESERVED slot-B partition inert (not erased)', () => {
    // reserved boot/firmware B partitions (no payload) must stay reserve so we
    // do not attempt the firehose erase that fails at the boot-LUN tail.
    const m = {
      ...manifest(),
      partitions: [{ label: 'xbl_config_b', lun: 1, slot: 'b' as const, role: 'boot' as const, group: 'BOOT' as const, ops: [{ op: 'reserve' as const, start_sector: 1936, num_partition_sectors: 128 }] }],
    };
    const out = expand(m, { kind: 'factory' });
    expect(out.partitions[0].ops).toEqual([{ op: 'reserve', start_sector: 1936, num_partition_sectors: 128 }]);
  });

  it('eraseSlotView keeps only the chosen slot, all erased', () => {
    const m = eraseSlotView(manifest(), 'b');
    expect(m.partitions.map((p) => p.label).sort()).toEqual(['efi_b', 'system_b', 'uefi_b', 'xbl_b']);
    expect(m.partitions.every((p) => p.ops.length > 0 && p.ops.every((o) => o.op === 'erase'))).toBe(true);
    expect(m.format.slots_present).toEqual(['b']);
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
