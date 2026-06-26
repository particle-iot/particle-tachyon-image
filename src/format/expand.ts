/**
 * Format expansion: select the partition subset of a particle_image_v1 for one
 * of the emit formats. The source archive is normally a full `factory` image;
 * expansion produces the smaller `ota-image` / `ota-boot` views, or the
 * NV-handling `factory` / `factory_blank` views.
 *
 *  Both factory variants PROGRAM slot A (+ shared firmware/GPT) and ERASE slot B,
 *  shipping a device with A active and B clean for the first OTA-to-B. They differ
 *  only in NV (modem calibration / IMEI / nvdata):
 *  - factory       : NV is PRESERVED (destructive ops on NVM partitions stripped),
 *                    so a full reflash keeps an already-provisioned modem.
 *  - factory_blank : NV is BLANKED (NVM partitions erased) — a factory-fresh wipe.
 *                    Hidden/rare.
 *  - ota-image     : just the chosen slot's OS (group A or B = efi_<slot>+system_<slot>).
 *  - ota-boot      : all BOOT + FIRMWARE (both slots) + the chosen slot's OS;
 *                    USER (userdata/persist) only if includeUserdata.
 */
import type { FormatKind, Slot } from '../model/types';
import type { ParticleImageV1, ManifestPartition, ManifestOp } from '../manifest/particleImageV1';

/** ops that mutate a partition's contents (anything other than an inert declaration). */
const DESTRUCTIVE_OPS = new Set<ManifestOp['op']>(['program', 'erase', 'zero', 'gpt', 'patch']);

export interface ExpandOpts {
  kind: FormatKind;
  slot?: Slot; // required for ota-image / ota-boot
  includeUserdata?: boolean;
}

function slotGroup(slot: Slot): 'A' | 'B' {
  if (slot === 'a') return 'A';
  if (slot === 'b') return 'B';
  throw new Error(`expand: slot must be 'a' or 'b' for this format (got '${slot}')`);
}

function keep(p: ManifestPartition, opts: ExpandOpts): boolean {
  switch (opts.kind) {
    case 'factory':
    case 'factory_blank':
      return true;
    case 'ota-image':
      return p.group === slotGroup(opts.slot!);
    case 'ota-boot': {
      if (p.group === 'BOOT' || p.group === 'FIRMWARE') return true;
      if (p.group === slotGroup(opts.slot!)) return true;
      if (p.group === 'USER') return !!opts.includeUserdata;
      return false;
    }
    default:
      throw new Error(`expand: unknown format kind ${opts.kind}`);
  }
}

/**
 * Turn a partition's ops into the erase ops that blank the same on-disk regions
 * (one per LUN/region, de-duplicated). Used to wipe slot B and, for
 * factory_blank, NV. Regions with no known geometry collapse to a bare erase.
 */
function eraseOpsFor(p: ManifestPartition): ManifestOp[] {
  const out: ManifestOp[] = [];
  const seen = new Set<string>();
  const add = (lun?: number, start?: number | string, num?: number | string) => {
    const key = `${lun ?? ''}|${start ?? ''}|${num ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ op: 'erase', lun, start_sector: start, num_partition_sectors: num });
  };
  for (const op of p.ops) {
    if (op.op === 'program' && op.chunks && op.chunks.length) {
      for (const c of op.chunks) add(c.lun, c.startSector, c.numSectors);
    } else if (op.op === 'program') {
      add(undefined, op.start_sector, op.num_partition_sectors);
    } else if (op.op === 'reserve' || op.op === 'zero' || op.op === 'erase') {
      add(op.lun, op.start_sector, op.num_partition_sectors);
    }
    // gpt/patch never appear on a slotted (A/B) partition; ignore.
  }
  return out;
}

/**
 * Clear slot B by turning the partitions the factory would otherwise COPY into A
 * (their `program`/`zero` ops) into RESERVE ops, and leaving already-reserved B
 * partitions untouched. The inactive slot ships declared-but-unwritten (no stale
 * copy of A) and is populated by the first OTA-to-B.
 *
 * We deliberately reserve rather than erase: a large firehose `erase` of the 12GB
 * system_b leaves the UFS device busy and the next big write (the NON-HLOS modem
 * image, core_nhlos_a) times out. Reserving keeps the flow identical to the stock
 * factory image minus the slot-B OS copy, which programs reliably.
 */
function blankSlotB(p: ManifestPartition): ManifestPartition {
  const ops: ManifestOp[] = [];
  for (const op of p.ops) {
    if (op.op === 'program' && op.chunks && op.chunks.length) {
      for (const c of op.chunks) ops.push({ op: 'reserve', lun: c.lun, start_sector: c.startSector, num_partition_sectors: c.numSectors });
    } else if (op.op === 'program') {
      ops.push({ op: 'reserve', start_sector: op.start_sector, num_partition_sectors: op.num_partition_sectors });
    } else if (op.op === 'zero') {
      ops.push({ op: 'reserve', lun: op.lun, start_sector: op.start_sector, num_partition_sectors: op.num_partition_sectors });
    } else {
      ops.push(op); // already reserve / erase: leave as-is
    }
  }
  return { ...p, ops };
}

/**
 * Apply the whole-image (factory / factory_blank) policy to a kept partition:
 *   - NVM         : preserved (factory) or blanked (factory_blank).
 *   - slot B      : OS/copies erased, reserved partitions left inert (see blankSlotB).
 *   - everything  : passed through (slot A + shared firmware/GPT are programmed).
 * Non-factory kinds pass through unchanged.
 */
function applyFactoryPolicy(p: ManifestPartition, kind: FormatKind): ManifestPartition {
  if (kind !== 'factory' && kind !== 'factory_blank') return p;
  if (p.group === 'NVM') {
    if (kind === 'factory_blank') return { ...p, ops: eraseOpsFor(p) };
    return { ...p, ops: p.ops.filter((o) => !DESTRUCTIVE_OPS.has(o.op)) };
  }
  if (p.slot === 'b') return blankSlotB(p);
  return p;
}

/**
 * Build a view that ERASES one slot: every partition belonging to slot A or B
 * (its OS, boot and firmware) turned into erase ops over the same regions, with
 * shared/NV/other partitions dropped. Used by `tachyon update --mode erase
 * --slot a|b` to wipe an inactive (or misbehaving) slot without touching the
 * other one. Geometry-only — no payloads are referenced.
 */
export function eraseSlotView(manifest: ParticleImageV1, slot: 'a' | 'b'): ParticleImageV1 {
  const partitions = manifest.partitions
    .filter((p) => p.slot === slot)
    .map((p) => ({ ...p, ops: eraseOpsFor(p) }));
  return {
    ...manifest,
    format: { ...manifest.format, slots_present: [slot] },
    partitions,
  };
}

export function expand(manifest: ParticleImageV1, opts: ExpandOpts): ParticleImageV1 {
  if (!manifest.format.emittable.includes(opts.kind)) {
    throw new Error(`expand: archive cannot emit '${opts.kind}' (emittable: ${manifest.format.emittable.join(', ')})`);
  }
  const wholeImage = opts.kind === 'factory' || opts.kind === 'factory_blank';
  if (!wholeImage) {
    const s = opts.slot;
    if (s !== 'a' && s !== 'b') throw new Error(`expand: '${opts.kind}' requires --slot a|b`);
    if (!manifest.format.slots_present.includes(s)) {
      throw new Error(`expand: slot '${s}' not present (have: ${manifest.format.slots_present.join(', ')})`);
    }
  }

  const partitions = manifest.partitions
    .filter((p) => keep(p, opts))
    .map((p) => applyFactoryPolicy(p, opts.kind));
  const slots: Slot[] = wholeImage ? manifest.format.slots_present : [opts.slot!];

  return {
    ...manifest,
    format: { ...manifest.format, kind: opts.kind, slots_present: slots },
    partitions,
  };
}
