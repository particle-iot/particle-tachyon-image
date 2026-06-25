/**
 * Format expansion: select the partition subset of a particle_image_v1 for one
 * of the three emit formats. The source archive is normally a full `factory`
 * image; expansion produces the smaller `ota-image` / `ota-boot` views.
 *
 *  - factory   : every partition.
 *  - ota-image : just the chosen slot's OS (group A or B = efi_<slot>+system_<slot>).
 *  - ota-boot  : all BOOT + FIRMWARE (both slots) + the chosen slot's OS;
 *                USER (userdata/persist) only if includeUserdata.
 */
import type { FormatKind, Slot } from '../model/types';
import type { ParticleImageV1, ManifestPartition } from '../manifest/particleImageV1';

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

export function expand(manifest: ParticleImageV1, opts: ExpandOpts): ParticleImageV1 {
  if (!manifest.format.emittable.includes(opts.kind)) {
    throw new Error(`expand: archive cannot emit '${opts.kind}' (emittable: ${manifest.format.emittable.join(', ')})`);
  }
  if (opts.kind !== 'factory') {
    const s = opts.slot;
    if (s !== 'a' && s !== 'b') throw new Error(`expand: '${opts.kind}' requires --slot a|b`);
    if (!manifest.format.slots_present.includes(s)) {
      throw new Error(`expand: slot '${s}' not present (have: ${manifest.format.slots_present.join(', ')})`);
    }
  }

  const partitions = manifest.partitions.filter((p) => keep(p, opts));
  const slots: Slot[] = opts.kind === 'factory' ? manifest.format.slots_present : [opts.slot!];

  return {
    ...manifest,
    format: { ...manifest.format, kind: opts.kind, slots_present: slots },
    partitions,
  };
}
