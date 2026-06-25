import { describe, it, expect } from 'vitest';
import {
  getSlotState, makeActivePending, makeInactiveFallback, markSuccessful, markUnbootable,
  activeSlot, planSlotSwitch, MAX_PRIORITY, MAX_RETRY, type SlotPart,
} from './index';

describe('slot attribute bits', () => {
  it('round-trips slot state', () => {
    expect(getSlotState(makeActivePending(0n))).toEqual({
      priority: MAX_PRIORITY, active: true, retries: MAX_RETRY, success: false, unbootable: false,
    });
  });
  it('makeInactiveFallback stays bootable, lower priority, inactive', () => {
    const s = getSlotState(makeInactiveFallback(makeActivePending(0n)));
    expect(s).toMatchObject({ active: false, unbootable: false, priority: MAX_PRIORITY - 1 });
  });
  it('markSuccessful commits; markUnbootable disables', () => {
    expect(getSlotState(markSuccessful(makeActivePending(0n))).success).toBe(true);
    const u = getSlotState(markUnbootable(makeActivePending(0n)));
    expect(u.unbootable).toBe(true);
    expect(u.active).toBe(false);
  });
  it('preserves unrelated low GPT flag bits', () => {
    expect(makeActivePending(0b101n) & 0b111n).toBe(0b101n);
  });
});

describe('activeSlot + planSlotSwitch', () => {
  const parts = (): SlotPart[] => {
    const a = makeActivePending(0n);
    const b = makeInactiveFallback(makeActivePending(0n));
    return [
      { label: 'system_a', lun: 0, slot: 'a', attr: a },
      { label: 'system_b', lun: 0, slot: 'b', attr: b },
      { label: 'xbl_a', lun: 1, slot: 'a', attr: a },
      { label: 'xbl_b', lun: 1, slot: 'b', attr: b },
    ];
  };

  it('resolves the active slot', () => {
    expect(activeSlot(makeActivePending(0n), makeInactiveFallback(makeActivePending(0n)))).toBe('a');
  });
  it('avoids an unbootable slot', () => {
    expect(activeSlot(markUnbootable(makeActivePending(0n)), makeActivePending(0n))).toBe('b');
  });
  it('plans a switch a -> b across all slot partitions', () => {
    const plan = planSlotSwitch(parts(), 'b');
    expect(plan.current).toBe('a');
    expect(plan.changes.map((c) => c.label).sort()).toEqual(['system_a', 'system_b', 'xbl_a', 'xbl_b']);
    expect(getSlotState(plan.changes.find((c) => c.label === 'system_b')!.toAttr).active).toBe(true);
  });
  it('no-op when target already active', () => {
    expect(planSlotSwitch(parts(), 'a').changes).toHaveLength(0);
  });
  it('rejects an invalid target', () => {
    expect(() => planSlotSwitch(parts(), 'c' as 'a')).toThrow(/must be/);
  });
});
