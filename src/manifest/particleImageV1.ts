/**
 * The Particle-owned `particle_image_v1` manifest — first entry of the image
 * ZIP. It carries the per-partition operation graph + hashes + an embedded
 * ed25519/JCS signature, and a `format` capability descriptor declaring which
 * of factory / ota-image / ota-boot this archive can produce.
 */
import type {
  Compression,
  FormatKind,
  Group,
  Role,
  Slot,
  SigningInfo,
  GptPatch,
  ChunkRef,
} from '../model/types';
import type { SectorValue } from '../xml/rawprogram';

export const PARTICLE_IMAGE_SCHEMA =
  'https://linux-dist.particle.io/schema/particle_image_v1.json';

/**
 * Serialized form of a PartitionOp inside the manifest (camelCase preserved).
 *
 * The geometry fields (start_sector / num_partition_sectors / file_sector_offset
 * / partofsingleimage) are what make this manifest a LOSSLESS projection of the
 * source rawprogram: a consumer can rebuild the exact rawprogram XML from the ops
 * alone, without the device GPT or the original XML. Single-source program ops
 * and erase/zero/gpt ops all carry them; multi-chunk program ops carry per-chunk
 * geometry in `chunks` (ChunkRef) instead.
 */
export type ManifestOp =
  | {
      op: 'program';
      source?: string;
      chunks?: ChunkRef[];
      sparse?: boolean;
      compression?: Compression;
      uncompressed_size?: number;
      file_sector_offset?: number;
      start_sector?: SectorValue;
      num_partition_sectors?: SectorValue;
      partofsingleimage?: boolean;
      sha256?: string;
      payload_sha256?: string;
    }
  | { op: 'erase'; lun?: number; start_sector?: SectorValue; num_partition_sectors?: SectorValue }
  | {
      op: 'zero';
      source?: string;
      lun?: number;
      start_sector?: SectorValue;
      num_partition_sectors?: SectorValue;
      file_sector_offset?: number;
    }
  | {
      op: 'gpt';
      which: 'primary' | 'backup';
      source: string;
      start_sector?: SectorValue;
      num_partition_sectors?: SectorValue;
    }
  | {
      // A partition that exists in the GPT but carries no payload (rawprogram
      // entry with filename=""). Inert on flash (qdl skips it), but its geometry
      // is retained so a slot can be erased on demand.
      op: 'reserve';
      lun?: number;
      start_sector?: SectorValue;
      num_partition_sectors?: SectorValue;
    }
  | { op: 'patch'; patches: GptPatch[] };

export interface ManifestPartition {
  label: string;
  lun: number;
  slot: Slot;
  role: Role;
  group: Group;
  size?: number;
  start_sector?: number;
  num_partition_sectors?: number;
  type_guid?: string;
  signed?: boolean;
  image_id?: string | null;
  ops: ManifestOp[];
}

export interface ParticleImageV1 {
  $schema: string;
  schema_version: 1;
  release_name?: string;
  version?: string;
  platform: string;
  board?: string;
  region?: string;
  variant?: string;
  distribution?: string;
  distribution_version?: string;
  sector_size: number;
  firehose?: string;
  /**
   * UFS provisioning XML carried in the image (e.g. "provision_ufs22.xml"), set
   * when the archive can re-provision the device's LUN geometry. A consumer
   * applies it (one qdl session, NO --finalize-provisioning unless the XML sets
   * bConfigDescrLock=1) BEFORE programming, then flashes — required because the
   * A/B layout changed the LUN count/sizes vs older factory images.
   */
  provision?: string;
  format: {
    kind: FormatKind;
    emittable: FormatKind[];
    slots_present: Slot[];
    groups: Partial<Record<Group, string[]>>;
  };
  partitions: ManifestPartition[];
  signing: {
    profile: SigningInfo['profile'];
    key_id?: string;
    algorithm: 'ed25519';
    digest_algorithm: 'sha256';
    canonicalization: 'jcs';
    signature?: string;
  };
}

export const MANIFEST_ENTRY_NAME = 'particle-image.json';

export function parseParticleImageV1(json: string | object): ParticleImageV1 {
  const m = (typeof json === 'string' ? JSON.parse(json) : json) as ParticleImageV1;
  if (m.schema_version !== 1) {
    throw new Error(`particle_image_v1: unsupported schema_version ${m.schema_version}`);
  }
  if (!Array.isArray(m.partitions)) throw new Error('particle_image_v1: missing partitions[]');
  if (!m.format?.groups) throw new Error('particle_image_v1: missing format.groups');
  return m;
}

export function buildParticleImageV1(m: ParticleImageV1): string {
  return JSON.stringify(m, null, 2) + '\n';
}
