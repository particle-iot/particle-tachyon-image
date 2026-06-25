/**
 * Format expansion: select the partition subset of a particle_image_v1 for one
 * of the emit formats. The source archive is normally a full `factory` image;
 * expansion produces the smaller `ota-image` / `ota-boot` views, or the
 * NV-handling `factory` / `factory_blank` views.
 *
 *  - factory       : every partition, but NV (modem calibration / IMEI / nvdata)
 *                    is left UNTOUCHED — any destructive op on an NVM-group
 *                    partition is stripped, so a full reflash preserves NV.
 *  - factory_blank : every partition, and every NVM partition is BLANKED (an
 *                    `erase` op is ensured) — a factory-fresh wipe. Hidden/rare.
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
 * Apply the NV policy to a kept partition. Only NVM-group partitions are
 * affected; everything else passes through untouched.
 *   - factory       : strip destructive ops (NV is preserved across a reflash).
 *   - factory_blank  : ensure an `erase` op (NV is wiped on a factory-fresh board).
 */
function applyNvPolicy(p: ManifestPartition, kind: FormatKind): ManifestPartition {
  if (p.group !== 'NVM') return p;
  if (kind === 'factory') {
    return { ...p, ops: p.ops.filter((o) => !DESTRUCTIVE_OPS.has(o.op)) };
  }
  if (kind === 'factory_blank') {
    return p.ops.some((o) => o.op === 'erase') ? p : { ...p, ops: [...p.ops, { op: 'erase' }] };
  }
  return p;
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
    .map((p) => applyNvPolicy(p, opts.kind));
  const slots: Slot[] = wholeImage ? manifest.format.slots_present : [opts.slot!];

  return {
    ...manifest,
    format: { ...manifest.format, kind: opts.kind, slots_present: slots },
    partitions,
  };
}
