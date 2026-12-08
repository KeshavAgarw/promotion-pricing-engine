import type { PricingBreakdown, RefundRequest, RefundResult, UnitBreakdown } from '../types/breakdown.js';

function checkedUnitIds(ids: readonly string[], units: ReadonlyMap<string, UnitBreakdown>): Set<string> {
  const checked = new Set<string>();
  for (const id of ids) {
    if (!units.has(id)) throw new RangeError(`Unknown refund unit: ${id}`);
    if (checked.has(id)) throw new RangeError(`Duplicate refund unit: ${id}`);
    checked.add(id);
  }
  return checked;
}

/** Calculate a refund from the original trusted breakdown and caller-supplied refund history. */
export function calculateRefund(
  breakdown: PricingBreakdown, request: RefundRequest, previouslyRefundedUnitIds: readonly string[] = [],
): RefundResult {
  const byId = new Map(breakdown.units.map((unit) => [unit.unitId, unit]));
  const refunded = checkedUnitIds(previouslyRefundedUnitIds, byId);
  const remaining = breakdown.units.filter((unit) => !refunded.has(unit.unitId));
  let selected: readonly UnitBreakdown[];

  switch (request.type) {
    case 'units': {
      const requested = checkedUnitIds(request.unitIds, byId);
      if (requested.size === 0) throw new RangeError('Refund requires at least one unit');
      for (const id of requested) {
        if (refunded.has(id)) throw new RangeError(`Unit already refunded: ${id}`);
      }
      selected = remaining.filter(({ unitId }) => requested.has(unitId));
      break;
    }
    case 'line':
    case 'lineQuantity': {
      if (!breakdown.lines.some(({ lineId }) => lineId === request.lineId)) {
        throw new RangeError(`Unknown refund line: ${request.lineId}`);
      }
      const lineUnits = remaining.filter(({ lineId }) => lineId === request.lineId);
      const quantity = request.type === 'lineQuantity' ? request.quantity : lineUnits.length;
      if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > lineUnits.length) {
        throw new RangeError('Refund quantity must be between one and the remaining refundable line quantity');
      }
      selected = lineUnits.slice(0, quantity);
      break;
    }
    case 'order':
      if (remaining.length === 0 && breakdown.units.length > 0) {
        throw new RangeError('Order has no remaining refundable units');
      }
      selected = remaining;
      break;
    default:
      throw new TypeError('Unknown refund request type');
  }

  return {
    unitIds: selected.map(({ unitId }) => unitId),
    refundMinor: selected.reduce((sum, { netPriceMinor }) => sum + netPriceMinor, 0),
  };
}
