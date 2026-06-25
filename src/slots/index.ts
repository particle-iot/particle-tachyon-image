/**
 * Qualcomm UEFI A/B slot selection via GPT partition-entry attribute bits.
 * Canonical home (shared by particle-cli and the on-device OTA service).
 *
 *   bits 48-49  PRIORITY     (higher preferred; 0 = not selected by priority)
 *   bit  50     ACTIVE       (slot the loader currently selects)
 *   bits 51-53  RETRY/tries  (decremented per boot; 0 + !success => give up)
 *   bit  54     SUCCESS      (booted OK; commit)
 *   bit  55     UNBOOTABLE   (never select)
 *
 * NOTE: confirm exact positions vs the BP QcomPkg/.../PartitionTableUpdate.h
 * before trusting on hardware — wrong bits brick slot selection. These match
 * the standard Qualcomm boot_control layout. Pure BigInt helpers: unit-testable
 * with no device.
 */

export const PRIORITY_SHIFT = 48n;
export const PRIORITY_MASK = 0x3n;
export const ACTIVE_BIT = 50n;
export const RETRY_SHIFT = 51n;
export const RETRY_MASK = 0x7n;
export const SUCCESS_BIT = 54n;
export const UNBOOTABLE_BIT = 55n;
export const MAX_PRIORITY = 3;
export const MAX_RETRY = 7;

export type Slot = 'a' | 'b';

export interface SlotState {
  priority: number;
  active: boolean;
  retries: number;
  success: boolean;
  unbootable: boolean;
}

const bit = (attr: bigint, n: bigint): bigint => (attr >> n) & 1n;
const setBit = (attr: bigint, n: bigint, v: boolean): bigint => (v ? attr | (1n << n) : attr & ~(1n << n));
const getField = (attr: bigint, shift: bigint, mask: bigint): number => Number((attr >> shift) & mask);
const setField = (attr: bigint, shift: bigint, mask: bigint, value: number): bigint =>
  (attr & ~(mask << shift)) | ((BigInt(value) & mask) << shift);

export function getSlotState(attr: bigint | number): SlotState {
  const a = BigInt(attr);
  return {
    priority: getField(a, PRIORITY_SHIFT, PRIORITY_MASK),
    active: bit(a, ACTIVE_BIT) === 1n,
    retries: getField(a, RETRY_SHIFT, RETRY_MASK),
    success: bit(a, SUCCESS_BIT) === 1n,
    unbootable: bit(a, UNBOOTABLE_BIT) === 1n,
  };
}

export function makeActivePending(attr: bigint | number, opts: { priority?: number; retries?: number } = {}): bigint {
  let a = BigInt(attr);
  a = setField(a, PRIORITY_SHIFT, PRIORITY_MASK, opts.priority ?? MAX_PRIORITY);
  a = setField(a, RETRY_SHIFT, RETRY_MASK, opts.retries ?? MAX_RETRY);
  a = setBit(a, ACTIVE_BIT, true);
  a = setBit(a, SUCCESS_BIT, false);
  a = setBit(a, UNBOOTABLE_BIT, false);
  return a;
}

export function makeInactiveFallback(attr: bigint | number, opts: { priority?: number } = {}): bigint {
  let a = BigInt(attr);
  a = setField(a, PRIORITY_SHIFT, PRIORITY_MASK, opts.priority ?? MAX_PRIORITY - 1);
  a = setBit(a, ACTIVE_BIT, false);
  return a;
}

export function markSuccessful(attr: bigint | number, opts: { retries?: number } = {}): bigint {
  let a = BigInt(attr);
  a = setBit(a, SUCCESS_BIT, true);
  a = setBit(a, UNBOOTABLE_BIT, false);
  a = setField(a, RETRY_SHIFT, RETRY_MASK, opts.retries ?? MAX_RETRY);
  return a;
}

export function markUnbootable(attr: bigint | number): bigint {
  let a = BigInt(attr);
  a = setBit(a, UNBOOTABLE_BIT, true);
  a = setBit(a, ACTIVE_BIT, false);
  a = setField(a, PRIORITY_SHIFT, PRIORITY_MASK, 0);
  return a;
}

export function activeSlot(attrA: bigint | number, attrB: bigint | number): Slot {
  const a = getSlotState(attrA);
  const b = getSlotState(attrB);
  if (a.active && !b.active) return 'a';
  if (b.active && !a.active) return 'b';
  const aBootable = !a.unbootable && a.priority > 0;
  const bBootable = !b.unbootable && b.priority > 0;
  if (aBootable && (!bBootable || a.priority >= b.priority)) return 'a';
  if (bBootable) return 'b';
  return 'a';
}

export interface SlotPart {
  label: string;
  lun: number;
  slot: Slot;
  attr: bigint | number;
}
export interface SlotChange {
  label: string;
  lun: number;
  slot: Slot;
  fromAttr: bigint;
  toAttr: bigint;
}
export interface SlotPlan {
  current: Slot;
  target: Slot;
  changes: SlotChange[];
}

export function planSlotSwitch(slotParts: SlotPart[], target: Slot): SlotPlan {
  if (target !== 'a' && target !== 'b') {
    throw new Error(`slot target must be 'a' or 'b' (got '${target}')`);
  }
  const sys = slotParts.filter((p) => /^system_[ab]$/.test(p.label));
  const ref = sys.length ? sys : slotParts;
  const a = ref.find((p) => p.slot === 'a');
  const b = ref.find((p) => p.slot === 'b');
  const current = activeSlot(a ? a.attr : 0n, b ? b.attr : 0n);

  const changes: SlotChange[] = [];
  for (const p of slotParts) {
    const fromAttr = BigInt(p.attr);
    const toAttr = p.slot === target ? makeActivePending(fromAttr) : makeInactiveFallback(fromAttr);
    if (toAttr !== fromAttr) {
      changes.push({ label: p.label, lun: p.lun, slot: p.slot, fromAttr, toAttr });
    }
  }
  return { current, target, changes };
}
