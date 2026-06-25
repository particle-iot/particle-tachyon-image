import { describe, it, expect } from 'vitest';
import { classify, partitionsByLun, type ImageModel } from '../index';

describe('classify', () => {
  it('derives slot/role/group from labels', () => {
    expect(classify('system_a', 0)).toEqual({ slot: 'a', role: 'system', group: 'A' });
    expect(classify('system_b', 0)).toEqual({ slot: 'b', role: 'system', group: 'B' });
    expect(classify('efi_b', 0)).toEqual({ slot: 'b', role: 'efi', group: 'B' });
    expect(classify('userdata', 0)).toEqual({ slot: 'none', role: 'userdata', group: 'USER' });
    expect(classify('persist', 0)).toEqual({ slot: 'none', role: 'persist', group: 'USER' });
    expect(classify('xbl_a', 1)).toEqual({ slot: 'a', role: 'boot', group: 'BOOT' });
    expect(classify('modemst1', 5)).toEqual({ slot: 'none', role: 'nvm', group: 'NVM' });
    expect(classify('uefi_a', 4)).toEqual({ slot: 'a', role: 'firmware', group: 'FIRMWARE' });
    expect(classify('PrimaryGPT', 0)).toEqual({ slot: 'none', role: 'gpt', group: 'OTHER' });
  });
});

describe('partitionsByLun', () => {
  it('groups partitions by lun preserving order', () => {
    const model = {
      partitions: [
        { label: 'xbl_a', lun: 1 },
        { label: 'system_a', lun: 0 },
        { label: 'xbl_b', lun: 1 },
      ],
    } as unknown as ImageModel;
    const m = partitionsByLun(model);
    expect(m.get(1)!.map((p) => p.label)).toEqual(['xbl_a', 'xbl_b']);
    expect(m.get(0)!.map((p) => p.label)).toEqual(['system_a']);
  });
});
