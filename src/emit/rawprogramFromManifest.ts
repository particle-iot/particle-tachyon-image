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

/**
 * Map a manifest view's partition ops to a single combined rawprogram XML plus a
 * patch XML. Entries are emitted in manifest order (which preserves factory flash
 * order: GPTs first, then per-LUN payloads), each carrying its own LUN so a single
 * combined file is unambiguous.
 */
export function toRawProgram(view: ParticleImageV1): RawProgramArtifacts {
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

  return { program: buildRawProgram(program), patch: buildPatch(patches) };
}
