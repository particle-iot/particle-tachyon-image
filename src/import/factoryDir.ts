/**
 * Import a built factory tree (the directory `make_factory_img.sh` produces, or
 * the unpacked factory zip) into a particle_image_v1 manifest.
 *
 * It reads the legacy image_manifest_v1 (manifest.json) for the EDL block, parses
 * every rawprogram/patch XML into the operation graph, enriches partitions from
 * partition_ext.xml (type GUID, size) and image-map.tsv (signed/image-id), and
 * hashes payload files that are present. The result is the single source of truth
 * the emitter writes into the manifest-first zip.
 */
import { readFileSync, existsSync, statSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseImageManifestV1, edlOf } from '../manifest/imageManifestV1';
import { parseRawProgram, parsePatch, type RawEntry, type PatchEntry } from '../xml/rawprogram';
import { classify } from '../model/types';
import { sha256, hashFileSync, peekFileSync, PayloadHasher } from '../hash';
import { decodeSparse, SPARSE_MAGIC } from '../sparse/decode';
import {
  PARTICLE_IMAGE_SCHEMA,
  type ParticleImageV1,
  type ManifestPartition,
  type ManifestOp,
} from '../manifest/particleImageV1';
import type { FormatKind, Group, Slot } from '../model/types';

export interface ImportOptions {
  /** signing profile recorded in the manifest (signature applied separately). */
  signingProfile?: 'test' | 'prod' | 'none';
  keyId?: string;
  /** compute payload hashes (sha256 + payload_sha256). Default true. */
  hashPayloads?: boolean;
}

const ZERO_RE = /(^|\/)(zero|zeros)[\w]*\.bin$/i;

function readMap(path: string): Map<string, { signed: boolean; imageId?: string }> {
  const m = new Map<string, { signed: boolean; imageId?: string }>();
  if (!existsSync(path)) return m;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const [file, signFlag, imageId] = t.split('\t');
    if (file) m.set(file, { signed: signFlag === 'yes', imageId: imageId || undefined });
  }
  return m;
}

function partitionExtGuids(path: string): Map<string, { typeGuid?: string; sizeBytes?: number }> {
  const m = new Map<string, { typeGuid?: string; sizeBytes?: number }>();
  if (!existsSync(path)) return m;
  const xml = readFileSync(path, 'utf8');
  // <partition label="x" type="GUID" size_in_kb="N" .../>
  const re = /<partition\b([^>]*)\/?>/g;
  let mm: RegExpExecArray | null;
  while ((mm = re.exec(xml))) {
    const attrs = mm[1];
    const label = /\blabel="([^"]*)"/.exec(attrs)?.[1];
    if (!label) continue;
    const typeGuid = /\btype="([^"]*)"/.exec(attrs)?.[1];
    const kb = /\bsize_in_kb="([^"]*)"/.exec(attrs)?.[1];
    m.set(label, { typeGuid, sizeBytes: kb ? Number(kb) * 1024 : undefined });
  }
  return m;
}

function hashPayload(dir: string, filename: string): { sha256: string; payloadSha256: string; uncompressedSize: number } | undefined {
  const p = join(dir, filename);
  if (!existsSync(p) || !statSync(p).isFile()) return undefined;

  // Sparse files are compact on disk; raw images (e.g. a 9GB rootfs.ext4) can
  // exceed the 2GiB Buffer limit, so hash those via chunked streaming.
  const magic = peekFileSync(p, 4);
  const sparse = magic.length === 4 && magic.readUInt32LE(0) === SPARSE_MAGIC;

  if (sparse) {
    const buf = readFileSync(p);
    const ph = new PayloadHasher();
    let expanded = 0;
    for (const op of decodeSparse(buf)) {
      if (op.kind === 'data') {
        ph.update(op.data);
        expanded += op.data.length;
      } else {
        ph.skip(op.length);
        expanded += op.length;
      }
    }
    return { sha256: sha256(buf), payloadSha256: ph.digest(), uncompressedSize: expanded };
  }

  // raw, uncompressed: the on-disk bytes ARE the expanded image, so the two
  // hashes coincide.
  const { sha256: h, size } = hashFileSync(p);
  return { sha256: h, payloadSha256: h, uncompressedSize: size };
}

export function importFactoryDir(dir: string, opts: ImportOptions = {}): ParticleImageV1 {
  const hashPayloadsFlag = opts.hashPayloads !== false;
  const legacy = parseImageManifestV1(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  const { platform, edl } = edlOf(legacy);

  // UFS provisioning XML: prefer an explicit edl.provision_xml reference, else
  // discover one by convention (make_factory_img.sh drops provision_ufs22.xml in
  // the tree but older manifests don't reference it). qdl accepts a single
  // provisioning XML; carry the first.
  const provision = ((): string | undefined => {
    const referenced = edl.provision_xml?.find((f) => existsSync(join(dir, f)));
    if (referenced) return referenced;
    const found = readdirSync(dir).find((f) => /^provision.*\.xml$/i.test(f));
    return found;
  })();

  const rawEntries: RawEntry[] = [];
  for (const f of edl.program_xml) rawEntries.push(...parseRawProgram(readFileSync(join(dir, f), 'utf8')));
  const patchEntries: PatchEntry[] = [];
  for (const f of edl.patch_xml) patchEntries.push(...parsePatch(readFileSync(join(dir, f), 'utf8')));

  const guids = partitionExtGuids(join(dir, 'partition_ext.xml'));
  const signMap = readMap(join(dir, 'image-map.tsv'));

  // group raw entries by label, preserving first-seen order (= flash order)
  const order: string[] = [];
  const byLabel = new Map<string, RawEntry[]>();
  for (const e of rawEntries) {
    if (!byLabel.has(e.label)) {
      byLabel.set(e.label, []);
      order.push(e.label);
    }
    byLabel.get(e.label)!.push(e);
  }

  const partitions: ManifestPartition[] = [];
  for (const label of order) {
    const entries = byLabel.get(label)!;
    const lun = entries[0].physicalPartitionNumber;
    const { slot, role, group } = classify(label, lun);
    const ops: ManifestOp[] = [];
    // Program payload entries are kept as full RawEntry objects so single-source
    // ops preserve their sector geometry verbatim (incl. expression start sectors);
    // multi-chunk ops project down to ChunkRef.
    const programEntries: RawEntry[] = [];

    // LUN to record on an op: only when it differs from the partition's own LUN
    // (e.g. xbl written redundantly to LUN1 and LUN2).
    const opLun = (e: RawEntry): number | undefined => (e.physicalPartitionNumber === lun ? undefined : e.physicalPartitionNumber);

    for (const e of entries) {
      if (e.kind === 'erase') {
        ops.push({ op: 'erase', lun: opLun(e), start_sector: e.startSector, num_partition_sectors: e.numPartitionSectors });
      } else if (e.kind === 'program') {
        if (label === 'PrimaryGPT' || label === 'BackupGPT') {
          if (e.filename) {
            ops.push({
              op: 'gpt',
              which: label === 'PrimaryGPT' ? 'primary' : 'backup',
              source: e.filename,
              start_sector: e.startSector,
              num_partition_sectors: e.numPartitionSectors,
            });
          }
        } else if (!e.filename) {
          // reserve: declared in the GPT but no payload. Retain its geometry so a
          // slot can be blanked (erased) on demand; inert otherwise.
          ops.push({ op: 'reserve', lun: opLun(e), start_sector: e.startSector, num_partition_sectors: e.numPartitionSectors });
        } else if (ZERO_RE.test(e.filename)) {
          ops.push({
            op: 'zero',
            source: e.filename,
            lun: opLun(e),
            start_sector: e.startSector,
            num_partition_sectors: e.numPartitionSectors,
            file_sector_offset: e.fileSectorOffset,
          });
        } else {
          programEntries.push(e);
        }
      }
    }

    if (programEntries.length === 1) {
      const e = programEntries[0];
      const op: ManifestOp = {
        op: 'program',
        source: e.filename,
        sparse: e.sparse,
        start_sector: e.startSector,
        num_partition_sectors: e.numPartitionSectors,
        file_sector_offset: e.fileSectorOffset,
        partofsingleimage: e.partofsingleimage,
      };
      if (hashPayloadsFlag) {
        const h = hashPayload(dir, e.filename);
        if (h) Object.assign(op, { sha256: h.sha256, payload_sha256: h.payloadSha256, uncompressed_size: h.uncompressedSize });
      }
      ops.push(op);
    } else if (programEntries.length > 1) {
      ops.push({
        op: 'program',
        chunks: programEntries.map((e) => ({
          source: e.filename,
          lun: opLun(e),
          startSector: typeof e.startSector === 'number' ? e.startSector : 0,
          numSectors: typeof e.numPartitionSectors === 'number' ? e.numPartitionSectors : 0,
          fileSectorOffset: e.fileSectorOffset,
          sparse: e.sparse,
          partofsingleimage: e.partofsingleimage,
        })),
      });
    }

    const sm = signMap.get(`${label}`) ?? (programEntries[0] ? signMap.get(programEntries[0].filename) : undefined);
    const g = guids.get(label) ?? guids.get(label.replace(/_[ab]$/, ''));
    partitions.push({
      label,
      lun,
      slot,
      role,
      group,
      size: g?.sizeBytes,
      type_guid: g?.typeGuid,
      signed: sm?.signed || undefined,
      image_id: sm?.imageId ?? null,
      ops,
    });
  }

  // attach all GPT-header patches to the PrimaryGPT partition, each carrying its
  // own LUN (physicalPartitionNumber) so the rawprogram patch XML round-trips.
  if (patchEntries.length) {
    const gptPart = partitions.find((p) => p.label === 'PrimaryGPT') ?? partitions.find((p) => p.role === 'gpt');
    if (gptPart) {
      gptPart.ops.push({
        op: 'patch',
        patches: patchEntries.map((pe) => ({
          physicalPartitionNumber: pe.physicalPartitionNumber,
          startSector: pe.startSector,
          byteOffset: pe.byteOffset,
          sizeBytes: pe.sizeInBytes,
          value: pe.value,
          filename: pe.filename,
          what: pe.what,
        })),
      });
    }
  }

  const groups = buildGroups(partitions);
  const slotsPresent = Array.from(new Set(partitions.map((p) => p.slot).filter((s): s is Exclude<Slot, 'none'> => s === 'a' || s === 'b')));
  const emittable: FormatKind[] = ['factory', 'factory_blank', 'ota-image', 'ota-boot'];

  return {
    $schema: PARTICLE_IMAGE_SCHEMA,
    schema_version: 1,
    release_name: legacy.release_name,
    version: legacy.version,
    platform,
    board: legacy.board,
    region: legacy.region,
    variant: legacy.variant,
    distribution: legacy.distribution,
    distribution_version: legacy.distribution_version,
    sector_size: 4096,
    firehose: edl.firehose,
    ...(provision ? { provision } : {}),
    format: { kind: 'factory', emittable, slots_present: slotsPresent, groups },
    partitions,
    signing: {
      profile: opts.signingProfile ?? 'test',
      key_id: opts.keyId,
      algorithm: 'ed25519',
      digest_algorithm: 'sha256',
      canonicalization: 'jcs',
    },
  };
}

function buildGroups(partitions: ManifestPartition[]): Partial<Record<Group, string[]>> {
  const groups: Partial<Record<Group, string[]>> = {};
  for (const p of partitions) {
    (groups[p.group] ??= []).push(p.label);
  }
  return groups;
}
