import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { importFactoryDir } from './factoryDir';
import { sha256 } from '../hash';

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

const partitionExt = `<?xml version="1.0" ?>
<data>
  <partition label="system_a" type="B921B045-1DF0-41C3-AF44-4C6F280D3FAE" size_in_kb="8" readonly="false"/>
</data>
`;

const systemImg = Buffer.from('THIS-IS-THE-SYSTEM-PAYLOAD');

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'factory-'));
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest));
  writeFileSync(join(dir, 'rawprogram0.xml'), rawprogram0);
  writeFileSync(join(dir, 'patch0.xml'), patch0);
  writeFileSync(join(dir, 'partition_ext.xml'), partitionExt);
  writeFileSync(join(dir, 'system_a.img'), systemImg);
  writeFileSync(join(dir, 'zeros_1sector.bin'), Buffer.alloc(4096));
  writeFileSync(join(dir, 'gpt_main0.bin'), Buffer.alloc(24576));
  writeFileSync(join(dir, 'gpt_backup0.bin'), Buffer.alloc(20480));
  // provisioning XML dropped in the tree by make_factory_img.sh but not referenced
  // in manifest.json — must still be discovered and carried.
  writeFileSync(join(dir, 'provision_ufs22.xml'), '<?xml version="1.0" ?>\n<data><ufs bNumberLU="0" /></data>\n');
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('importFactoryDir', () => {
  it('builds partitions with the right op graph', () => {
    const m = importFactoryDir(dir);
    expect(m.platform).toBe('qcm6490');
    expect(m.region).toBe('NA');

    const sys = m.partitions.find((p) => p.label === 'system_a')!;
    expect(sys.role).toBe('system');
    expect(sys.slot).toBe('a');
    // erase now preserves its geometry so the rawprogram round-trips
    expect(sys.ops[0]).toEqual({ op: 'erase', start_sector: 100, num_partition_sectors: 50 });
    const prog = sys.ops.find((o) => o.op === 'program') as {
      op: 'program';
      source?: string;
      payload_sha256?: string;
      start_sector?: number;
      num_partition_sectors?: number;
    };
    expect(prog.source).toBe('system_a.img');
    expect(prog.payload_sha256).toBe(sha256(systemImg));
    expect(prog.start_sector).toBe(100);
    expect(prog.num_partition_sectors).toBe(2);
    expect(sys.type_guid).toBe('B921B045-1DF0-41C3-AF44-4C6F280D3FAE');

    const persist = m.partitions.find((p) => p.label === 'persist')!;
    expect(persist.ops).toEqual([
      { op: 'zero', source: 'zeros_1sector.bin', start_sector: 6, num_partition_sectors: 1, file_sector_offset: 0 },
    ]);

    const gpt = m.partitions.find((p) => p.label === 'PrimaryGPT')!;
    expect(gpt.ops.some((o) => o.op === 'gpt')).toBe(true);
    expect(gpt.ops.some((o) => o.op === 'patch')).toBe(true);
  });

  it('discovers an unreferenced provisioning XML and carries it', () => {
    const m = importFactoryDir(dir);
    expect(m.provision).toBe('provision_ufs22.xml');
  });

  it('records the firehose and is hashed deterministically', () => {
    const a = importFactoryDir(dir);
    const b = importFactoryDir(dir);
    expect(a.firehose).toBe('prog_firehose_ddr.elf');
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });
});
