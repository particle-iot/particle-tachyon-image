/**
 * The operation-graph model — the single in-memory representation that every
 * importer (Qualcomm manifest/rawprogram/patch XML, particle_image_v1) parses
 * INTO and every exporter (qdl XML, particle_image_v1 zip) builds FROM.
 *
 * It is deliberately a superset of the Qualcomm rawprogram/patch grammar so we
 * can losslessly round-trip a real factory image AND describe Particle-specific
 * OTA semantics (slots, groups, per-partition hashes, signing).
 */

export const DEFAULT_SECTOR_SIZE = 4096;

export type Slot = 'a' | 'b' | 'none';

export type Role =
  | 'boot'       // xbl / xbl_config (LUN1/2)
  | 'firmware'   // uefi/tz/aop/hyp/dtb/... (LUN4)
  | 'efi'        // ESP (FAT)
  | 'system'     // rootfs
  | 'userdata'   // user data (not slotted)
  | 'persist'    // persist (not slotted)
  | 'nvm'        // modem NV (fsc/fsg/modemst/nvdata)
  | 'gpt'        // PrimaryGPT / BackupGPT pseudo-partitions
  | 'other';

export type Group = 'BOOT' | 'FIRMWARE' | 'A' | 'B' | 'USER' | 'NVM' | 'OTHER';

export type Compression = 'none' | 'gzip' | 'zstd';

export type FormatKind = 'factory' | 'factory_blank' | 'ota-image' | 'ota-boot';

/**
 * One contiguous chunk of a partition payload. The real factory writes the OS
 * as ~61 sequential <program> chunks (sysfs_1.ext4 …); each is a ChunkRef.
 */
export interface ChunkRef {
  /** Entry name (inside the zip) or filesystem path of the payload chunk. */
  source: string;
  /**
   * LUN this chunk is written to. Usually the partition's LUN, but some images
   * write one payload to several LUNs (e.g. xbl to LUN1 and LUN2 for boot
   * redundancy), so each chunk carries its own.
   */
  lun?: number;
  /** Absolute LBA (LUN-relative) where this chunk is written. */
  startSector: number;
  /** Number of sectors this chunk occupies on the partition. */
  numSectors: number;
  /** Sector offset into the source file (rawprogram file_sector_offset). */
  fileSectorOffset?: number;
  /** Android sparse image. */
  sparse?: boolean;
  /** rawprogram partofsingleimage hint (consecutive chunks form one image). */
  partofsingleimage?: boolean;
}

/** A GPT header/table patch directive (rawprogram patch*.xml <patch>). */
export interface GptPatch {
  /** LUN the patch targets (rawprogram physical_partition_number). */
  physicalPartitionNumber?: number;
  /** May be a literal LBA or an expression, e.g. "NUM_DISK_SECTORS-5.". */
  startSector: number | string;
  byteOffset: number;
  sizeBytes: number;
  /** Literal or expression, e.g. "NUM_DISK_SECTORS-6." or "CRC32(2,4096)". */
  value: string;
  /** Target file, e.g. "gpt_main0.bin" or "DISK". */
  filename: string;
  what?: string;
}

/** A single operation applied to a partition, in order. */
export type PartitionOp =
  | {
      op: 'program';
      /** Single-file payload (mutually exclusive with chunks). */
      source?: string;
      /** Multi-chunk payload (the sysfs_N pattern). */
      chunks?: ChunkRef[];
      sparse?: boolean;
      compression?: Compression;
      /** Size of the decompressed stream handed to the writer. */
      uncompressedSize?: number;
      fileSectorOffset?: number;
      /** sha256 of the (possibly compressed) zip entry bytes. */
      sha256?: string;
      /** sha256 of the fully-expanded raw image (holes as zeros). */
      payloadSha256?: string;
    }
  | { op: 'erase' }                                   // UFS unmap of the whole partition
  | { op: 'zero'; source?: string }                   // write a zeros file across the partition
  | { op: 'gpt'; which: 'primary' | 'backup'; source: string }
  | { op: 'patch'; patches: GptPatch[] };

export interface Partition {
  label: string;
  lun: number;
  slot: Slot;
  role: Role;
  group: Group;
  /** Declared size in bytes (from partition_ext size_in_kb); 0/undefined = grow. */
  sizeBytes?: number;
  startSector?: number;
  numSectors?: number;
  typeGuid?: string;
  readonly?: boolean;
  /** Qualcomm-signed boot/firmware blob. */
  signed?: boolean;
  /** sectoolsv2 image-id when signed (e.g. "UEFI"). */
  imageId?: string;
  ops: PartitionOp[];
}

export interface SigningInfo {
  profile: 'test' | 'prod' | 'none';
  keyId?: string;
  algorithm: 'ed25519';
  digestAlgorithm: 'sha256';
  canonicalization: 'jcs';
  /** base64 signature over the canonical digest of the manifest (blank sig). */
  signature?: string;
}

export interface ImageMeta {
  schemaVersion: 1;
  releaseName?: string;
  version?: string;
  platform: string;       // qcm6490
  board?: string;         // formfactor_dvt
  region?: string;        // NA | RoW
  variant?: string;       // headless | desktop | factory
  os?: string;
  distribution?: string;
  distributionVersion?: string;
  sectorSize: number;     // 4096
}

/** Declares which emit formats this image can produce and its partition groups. */
export interface FormatDescriptor {
  kind: FormatKind;
  emittable: FormatKind[];
  slotsPresent: Slot[];
  /** group name -> ordered partition labels */
  groups: Partial<Record<Group, string[]>>;
}

/**
 * The whole image. Partitions are stored flat (each carries its `lun`); group
 * by lun with `partitionsByLun()` when emitting per-LUN rawprogram files.
 */
export interface ImageModel {
  meta: ImageMeta;
  format: FormatDescriptor;
  /** In flash order (LUN1, LUN2, LUN4, LUN0, LUN5). */
  partitions: Partition[];
  signing: SigningInfo;
  /** Firehose programmer filename (prog_firehose_*.elf). */
  firehose?: string;
}

export function partitionsByLun(model: ImageModel): Map<number, Partition[]> {
  const m = new Map<number, Partition[]>();
  for (const p of model.partitions) {
    const arr = m.get(p.lun) ?? [];
    arr.push(p);
    m.set(p.lun, arr);
  }
  return m;
}

/** Derive slot/role/group from a partition label and its LUN. */
export function classify(label: string, lun: number): { slot: Slot; role: Role; group: Group } {
  const slot: Slot = label.endsWith('_a') ? 'a' : label.endsWith('_b') ? 'b' : 'none';
  const base = label.replace(/_[ab]$/, '');

  if (label === 'PrimaryGPT' || label === 'BackupGPT') {
    return { slot: 'none', role: 'gpt', group: 'OTHER' };
  }
  if (base === 'efi') return { slot, role: 'efi', group: slot === 'b' ? 'B' : 'A' };
  if (base === 'system') return { slot, role: 'system', group: slot === 'b' ? 'B' : 'A' };
  if (base === 'userdata') return { slot: 'none', role: 'userdata', group: 'USER' };
  if (base === 'persist') return { slot: 'none', role: 'persist', group: 'USER' };
  if (base === 'xbl' || base === 'xbl_config') return { slot, role: 'boot', group: 'BOOT' };
  if (['fsc', 'fsg', 'modemst1', 'modemst2', 'nvdata1', 'nvdata2'].includes(base)) {
    return { slot: 'none', role: 'nvm', group: 'NVM' };
  }
  if (lun === 4) return { slot, role: 'firmware', group: 'FIRMWARE' };
  return { slot, role: 'other', group: 'OTHER' };
}
