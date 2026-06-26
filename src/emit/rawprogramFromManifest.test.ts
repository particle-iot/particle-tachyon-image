import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { importFactoryDir } from '../import/factoryDir';
import { toRawProgram, toRawProgramPerLun } from './rawprogramFromManifest';
import { parseRawProgram, parsePatch, type RawEntry, type PatchEntry } from '../xml/rawprogram';

// A small but representative factory tree: erase + single-source program + zero +
// primary/backup GPT (with a NUM_DISK_SECTORS expression) + a GPT patch.
let dir: string;

const manifest = {
  $schema: 'x',
  release_name: 'tachyon-test',
  version: '1.2.0',
  region: 'NA',
  variant: 'headless',
  board: 'formfactor_dvt',
  distribution: 'ubuntu',
  distribution_version: '24.04',
  targets: [
    {
      qcm6490: {
        edl: {
          base: '.',
          firehose: 'prog_firehose_ddr.elf',
          program_xml: ['rawprogram0.xml'],
          patch_xml: ['patch0.xml'],
        },
      },
    },
  ],
};

const rawprogram0 = `<?xml version="1.0" ?>
<data>
  <erase start_sector="100" physical_partition_number="0" num_partition_sectors="50" SECTOR_SIZE_IN_BYTES="4096" label="system_a"/>
  <program start_sector="100" physical_partition_number="0" file_sector_offset="0" num_partition_sectors="2" filename="system_a.img" sparse="false" SECTOR_SIZE_IN_BYTES="4096" label="system_a"/>
  <program start_sector="6" physical_partition_number="0" file_sector_offset="0" num_partition_sectors="1" filename="zeros_1sector.bin" sparse="false" SECTOR_SIZE_IN_BYTES="4096" label="persist"/>
  <program start_sector="0" physical_partition_number="0" file_sector_offset="0" num_partition_sectors="6" filename="gpt_main0.bin" sparse="false" SECTOR_SIZE_IN_BYTES="4096" label="PrimaryGPT"/>
  <program start_sector="NUM_DISK_SECTORS-5." physical_partition_number="0" file_sector_offset="0" num_partition_sectors="5" filename="gpt_backup0.bin" sparse="false" SECTOR_SIZE_IN_BYTES="4096" label="BackupGPT"/>
</data>
`;

const patch0 = `<?xml version="1.0" ?>
<patches>
  <patch start_sector="2" byte_offset="296" physical_partition_number="0" size_in_bytes="8" value="NUM_DISK_SECTORS-6." filename="gpt_main0.bin" SECTOR_SIZE_IN_BYTES="4096" what="Update last partition size."/>
</patches>
`;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'emit-'));
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest));
  writeFileSync(join(dir, 'rawprogram0.xml'), rawprogram0);
  writeFileSync(join(dir, 'patch0.xml'), patch0);
  writeFileSync(join(dir, 'system_a.img'), Buffer.from('PAYLOAD'));
  writeFileSync(join(dir, 'zeros_1sector.bin'), Buffer.alloc(4096));
  writeFileSync(join(dir, 'gpt_main0.bin'), Buffer.alloc(24576));
  writeFileSync(join(dir, 'gpt_backup0.bin'), Buffer.alloc(20480));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** flash-critical subset, with the optional defaults normalized as qdl reads them. */
const essential = (e: RawEntry) => ({
  kind: e.kind,
  label: e.label,
  lun: e.physicalPartitionNumber,
  start: e.startSector,
  num: e.numPartitionSectors,
  filename: e.filename,
  offset: e.fileSectorOffset ?? 0,
  sparse: e.sparse ?? false,
});
const sortKey = (x: ReturnType<typeof essential>) => `${x.lun}|${x.filename}|${x.start}|${x.kind}`;
const norm = (xs: RawEntry[]) => xs.map(essential).sort((a, b) => sortKey(a).localeCompare(sortKey(b)));

const essentialPatch = (p: PatchEntry) => ({
  lun: p.physicalPartitionNumber,
  start: p.startSector,
  byteOffset: p.byteOffset,
  size: p.sizeInBytes,
  value: p.value,
  filename: p.filename,
});

describe('toRawProgram (manifest -> rawprogram)', () => {
  it('reproduces the source rawprogram entries from the manifest alone', () => {
    const m = importFactoryDir(dir);
    const { program } = toRawProgram(m);
    const rebuilt = parseRawProgram(program);
    const original = parseRawProgram(rawprogram0);
    expect(norm(rebuilt)).toEqual(norm(original));
    // the expression start sector survives verbatim
    const backup = rebuilt.find((e) => e.filename === 'gpt_backup0.bin')!;
    expect(backup.startSector).toBe('NUM_DISK_SECTORS-5.');
  });

  it('reproduces the patch entries with their LUN', () => {
    const m = importFactoryDir(dir);
    const { patch } = toRawProgram(m);
    const rebuilt = parsePatch(patch).map(essentialPatch);
    const original = parsePatch(patch0).map(essentialPatch);
    expect(rebuilt).toEqual(original);
  });

  it('emits only the partitions present in the (expanded) view', () => {
    const m = importFactoryDir(dir);
    const view = { ...m, partitions: m.partitions.filter((p) => p.label === 'persist') };
    const entries = parseRawProgram(toRawProgram(view).program);
    expect(entries.map((e) => e.filename)).toEqual(['zeros_1sector.bin']);
  });

  it('writes a multi-LUN program chunk to each LUN, and reserve as filename=""', () => {
    const view: any = {
      sector_size: 4096,
      partitions: [
        // xbl written redundantly to LUN1 and LUN2
        {
          label: 'xbl_a', lun: 1, slot: 'a', role: 'boot', group: 'BOOT',
          ops: [{ op: 'program', chunks: [
            { source: 'xbl.elf', startSector: 6, numSectors: 901 },
            { source: 'xbl.elf', lun: 2, startSector: 6, numSectors: 901 },
          ] }],
        },
        // a reserved (no-payload) partition
        { label: 'xbl_b', lun: 1, slot: 'b', role: 'boot', group: 'BOOT', ops: [{ op: 'reserve', start_sector: 1035, num_partition_sectors: 901 }] },
      ],
    };
    const entries = parseRawProgram(toRawProgram(view).program);
    const xblA = entries.filter((e) => e.label === 'xbl_a');
    expect(xblA.map((e) => e.physicalPartitionNumber).sort()).toEqual([1, 2]);
    const xblB = entries.find((e) => e.label === 'xbl_b')!;
    expect(xblB.filename).toBe('');
    expect(xblB.startSector).toBe(1035);
  });

  it('per-LUN emission groups by LUN and writes data before GPT', () => {
    const view: any = {
      sector_size: 4096,
      partitions: [
        { label: 'system_a', lun: 0, slot: 'a', role: 'system', group: 'A', ops: [{ op: 'program', source: 'rootfs.ext4', start_sector: 262150, num_partition_sectors: 100 }] },
        { label: 'PrimaryGPT', lun: 0, slot: 'none', role: 'gpt', group: 'OTHER', ops: [
          { op: 'gpt', which: 'primary', source: 'gpt_main0.bin', start_sector: 0, num_partition_sectors: 6 },
          { op: 'gpt', which: 'primary', source: 'gpt_main4.bin', start_sector: 0, num_partition_sectors: 6 },
        ] },
        { label: 'uefi_a', lun: 4, slot: 'a', role: 'firmware', group: 'FIRMWARE', ops: [{ op: 'program', source: 'uefi.elf', start_sector: 17094, num_partition_sectors: 1280 }] },
      ],
    };
    const perLun = toRawProgramPerLun(view);
    expect(perLun.map((x) => x.lun)).toEqual([0, 4]);
    const lun0 = parseRawProgram(perLun.find((x) => x.lun === 0)!.program);
    // data (system_a) comes before the GPT entry on the same LUN
    expect(lun0.map((e) => e.label)).toEqual(['system_a', 'PrimaryGPT']);
    const lun4 = parseRawProgram(perLun.find((x) => x.lun === 4)!.program);
    expect(lun4.map((e) => e.filename)).toEqual(['uefi.elf', 'gpt_main4.bin']);
  });

  it('erase ops become <erase> entries on the right LUN', () => {
    const view: any = {
      sector_size: 4096,
      partitions: [
        { label: 'system_b', lun: 0, slot: 'b', role: 'system', group: 'B', ops: [{ op: 'erase', start_sector: 3407878, num_partition_sectors: 3145728 }] },
        { label: 'xbl_b', lun: 1, slot: 'b', role: 'boot', group: 'BOOT', ops: [{ op: 'erase', lun: 2, start_sector: 1035, num_partition_sectors: 901 }] },
      ],
    };
    const entries = parseRawProgram(toRawProgram(view).program);
    expect(entries.every((e) => e.kind === 'erase')).toBe(true);
    expect(entries.find((e) => e.label === 'system_b')!.numPartitionSectors).toBe(3145728);
    expect(entries.find((e) => e.label === 'xbl_b')!.physicalPartitionNumber).toBe(2);
  });
});
