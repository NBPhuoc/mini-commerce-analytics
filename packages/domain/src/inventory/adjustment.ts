const maxQuantity = 2_147_483_647;

function validQuantity(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= maxQuantity;
}

export function adjustInventory(
  physical: number,
  reserved: number,
  delta: unknown,
):
  | { physical: number; reserved: number; available: number }
  | {
      error: 'INVALID_INPUT' | 'INSUFFICIENT_AVAILABLE' | 'INVENTORY_INVARIANT';
    } {
  if (
    !validQuantity(physical) ||
    !validQuantity(reserved) ||
    reserved > physical
  )
    return { error: 'INVENTORY_INVARIANT' };
  if (
    typeof delta !== 'number' ||
    !Number.isInteger(delta) ||
    delta === 0 ||
    Math.abs(delta) > maxQuantity
  )
    return { error: 'INVALID_INPUT' };
  const next = physical + delta;
  if (next < reserved) return { error: 'INSUFFICIENT_AVAILABLE' };
  if (!validQuantity(next)) return { error: 'INVALID_INPUT' };
  return { physical: next, reserved, available: next - reserved };
}
