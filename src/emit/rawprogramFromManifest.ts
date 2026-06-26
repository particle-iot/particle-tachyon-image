/**
 * Rebuild Qualcomm rawprogram + patch XML from a particle_image_v1 view.
 *
 * This is the inverse of the rawprogram parsing in importFactoryDir: every op in
 * the (already format/slot-expanded) manifest is projected back to a RawEntry /
 * PatchEntry and serialized with the shared XML writers. Because the manifest is
 * geometry-complete (start_sector / num_partition_sectors / file_sector_offset /
 * sparse preserved per op and per chunk), the result is a faithful, flashable
 * rawprogram WITHOUT needing the device GPT or the original XML.
 *
 * A consumer (the CLI's `tachyon update`) writes these two strings next to the
 * firehose programmer and hands them to qdl, which resolves the payload files
 * (op.source names) from the image zip via `--zip`.
 */
import type { ParticleImageV1 } from '../manifest/particleImageV1';
import { buildRawProgram, buildPatch, type RawEntry, type PatchEntry } from '../xml/rawprogram';

/** A GPT op's payload is `gpt_main<N>.bin` / `gpt_backup<N>.bin`; N is the LUN. */
function lunFromGptSource(source: string, fallback: number): number {
  const m = /(\d+)\.bin$/.exec(source);
  return m ? Number(m[1]) : fallback;
}

export interface RawProgramArtifacts {
  /** rawprogram XML (program/erase entries). */
  program: string;
  /** patch XML (GPT-header arithmetic); empty <patches> if none. */
  patch: string;
}

/** Lower-level: project a manifest view to flat RawEntry[]/PatchEntry[] (qdl-ready). */
function buildEntries(view: ParticleImageV1): { program: RawEntry[]; patches: PatchEntry[] } {
  const sectorSize = view.sector_size || 4096;
  const program: RawEntry[] = [];
  const patches: PatchEntry[] = [];

  for (const p of view.partitions) {
    for (const op of p.ops) {
      switch (op.op) {
        case 'program': {
          if (op.chunks && op.chunks.length) {
            for (const c of op.chunks) {
              program.push({
                kind: 'program',
                label: p.label,
                physicalPartitionNumber: c.lun ?? p.lun,
                startSector: c.startSector,
                numPartitionSectors: c.numSectors,
                sectorSizeInBytes: sectorSize,
                filename: c.source,
                fileSectorOffset: c.fileSectorOffset,
                sparse: c.sparse,
                partofsingleimage: c.partofsingleimage,
              });
            }
          } else if (op.source) {
            program.push({
              kind: 'program',
              label: p.label,
              physicalPartitionNumber: p.lun,
              startSector: op.start_sector ?? 0,
              numPartitionSectors: op.num_partition_sectors ?? 0,
              sectorSizeInBytes: sectorSize,
              filename: op.source,
              fileSectorOffset: op.file_sector_offset,
              sparse: op.sparse,
              partofsingleimage: op.partofsingleimage,
            });
          }
          break;
        }
        case 'zero':
          program.push({
            kind: 'program',
            label: p.label,
            physicalPartitionNumber: op.lun ?? p.lun,
            startSector: op.start_sector ?? 0,
            numPartitionSectors: op.num_partition_sectors ?? 0,
            sectorSizeInBytes: sectorSize,
            filename: op.source ?? '',
            fileSectorOffset: op.file_sector_offset,
          });
          break;
        case 'reserve':
          // declared-but-no-payload: emit a filename="" program entry so the
          // rawprogram round-trips; qdl performs no write for it.
          program.push({
            kind: 'program',
            label: p.label,
            physicalPartitionNumber: op.lun ?? p.lun,
            startSector: op.start_sector ?? 0,
            numPartitionSectors: op.num_partition_sectors ?? 0,
            sectorSizeInBytes: sectorSize,
            filename: '',
          });
          break;
        case 'erase':
          program.push({
            kind: 'erase',
            label: p.label,
            physicalPartitionNumber: op.lun ?? p.lun,
            startSector: op.start_sector ?? 0,
            numPartitionSectors: op.num_partition_sectors ?? 0,
            sectorSizeInBytes: sectorSize,
            filename: '',
          });
          break;
        case 'gpt':
          program.push({
            kind: 'program',
            label: p.label,
            physicalPartitionNumber: lunFromGptSource(op.source, p.lun),
            startSector: op.start_sector ?? 0,
            numPartitionSectors: op.num_partition_sectors ?? 0,
            sectorSizeInBytes: sectorSize,
            filename: op.source,
          });
          break;
        case 'patch':
          for (const pt of op.patches) {
            patches.push({
              physicalPartitionNumber: pt.physicalPartitionNumber ?? p.lun,
              startSector: pt.startSector,
              byteOffset: pt.byteOffset,
              sizeInBytes: pt.sizeBytes,
              value: pt.value,
              filename: pt.filename,
              sectorSizeInBytes: sectorSize,
              what: pt.what,
            });
          }
          break;
      }
    }
  }

  // qdl's program-tag parser expects every entry to carry file_sector_offset and
  // size_in_KB (the factory ptool always emits them); fill the derivable defaults
  // so a reconstructed rawprogram is accepted exactly like the original.
  for (const e of program) {
    if (e.fileSectorOffset === undefined) e.fileSectorOffset = 0;
    if (e.sizeKB === undefined && typeof e.numPartitionSectors === 'number') {
      e.sizeKB = (e.numPartitionSectors * sectorSize) / 1024;
    }
  }

  return { program, patches };
}

export function toRawProgram(view: ParticleImageV1): RawProgramArtifacts {
  const { program, patches } = buildEntries(view);
  return { program: buildRawProgram(program), patch: buildPatch(patches) };
}

const gptRank = (e: RawEntry) => (e.label === 'PrimaryGPT' ? 1 : e.label === 'BackupGPT' ? 2 : 0);

export interface PerLunArtifacts {
  lun: number;
  program: string;
  patch: string;
}

/**
 * Emit one rawprogram (+ patch) per LUN, matching the stock factory layout that
 * qdl flashes reliably: LUNs are written sequentially, and within each LUN the
 * partition DATA is written first and the GPT (PrimaryGPT then BackupGPT) last.
 * Our single-combined rawprogram instead rewrote every GPT mid-stream and churned
 * LUN switches, which wedged the firehose on the NON-HLOS modem write — so the
 * device-write path uses this per-LUN form.
 */
export function toRawProgramPerLun(view: ParticleImageV1): PerLunArtifacts[] {
  const { program, patches } = buildEntries(view);
  const luns = Array.from(new Set([...program.map((e) => e.physicalPartitionNumber), ...patches.map((p) => p.physicalPartitionNumber)])).sort((a, b) => a - b);
  const out: PerLunArtifacts[] = [];
  for (const lun of luns) {
    const entries = program.filter((e) => e.physicalPartitionNumber === lun);
    // stable sort: data entries keep their order, GPT entries move to the end.
    const ordered = entries.map((e, i) => ({ e, i })).sort((a, b) => gptRank(a.e) - gptRank(b.e) || a.i - b.i).map((x) => x.e);
    const lunPatches = patches.filter((p) => p.physicalPartitionNumber === lun);
    out.push({ lun, program: buildRawProgram(ordered), patch: buildPatch(lunPatches) });
  }
  return out;
}
