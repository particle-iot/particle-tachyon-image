import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseRawProgram, buildRawProgram, parsePatch, buildPatch } from './rawprogram';

const FIX = join(__dirname, '..', '..', 'test', 'fixtures', 'factory');
const read = (f: string) => readFileSync(join(FIX, f), 'utf8');

describe('rawprogram XML (real factory fixtures)', () => {
  it('parses the real unsparse rawprogram: erase ops + chunked system', () => {
    const entries = parseRawProgram(read('rawprogram_unsparse0.xml'));
    expect(entries.length).toBeGreaterThan(50);

    // explicit factory erases that "blow away" partitions
    const erased = entries.filter((e) => e.kind === 'erase').map((e) => e.label);
    expect(erased).toEqual(expect.arrayContaining(['frp', 'misc', 'system_a']));

    // the OS is written as many sequential program chunks for system_a
    const sysChunks = entries.filter((e) => e.kind === 'program' && e.label === 'system_a');
    expect(sysChunks.length).toBeGreaterThan(10);
    expect(sysChunks[0].filename).toMatch(/sysfs_1\.ext4$/);
    expect(typeof sysChunks[0].startSector).toBe('number');
  });

  it('round-trips rawprogram losslessly (parse -> build -> parse)', () => {
    const original = parseRawProgram(read('rawprogram_unsparse0.xml'));
    const reparsed = parseRawProgram(buildRawProgram(original));
    expect(reparsed).toEqual(original);
  });

  it('preserves NUM_DISK_SECTORS expressions verbatim', () => {
    const entries = parseRawProgram(read('rawprogram1.xml'));
    const reparsed = parseRawProgram(buildRawProgram(entries));
    expect(reparsed).toEqual(entries);
    // at least one BackupGPT entry carries an expression start_sector
    const exprs = entries.filter((e) => typeof e.startSector === 'string');
    for (const e of exprs) expect(String(e.startSector)).toContain('NUM_DISK_SECTORS');
  });
});

describe('patch XML (real factory fixtures)', () => {
  it('parses and round-trips patch0.xml with CRC32 + NUM_DISK_SECTORS values', () => {
    const patches = parsePatch(read('patch0.xml'));
    expect(patches.length).toBeGreaterThan(5);
    const values = patches.map((p) => p.value);
    expect(values.some((v) => v.includes('CRC32'))).toBe(true);
    expect(values.some((v) => v.includes('NUM_DISK_SECTORS'))).toBe(true);

    const reparsed = parsePatch(buildPatch(patches));
    expect(reparsed).toEqual(patches);
  });
});
