import type { Cart, CartUnit } from '../types/cart.js';
import { validateCart } from './validation.js';

export function cartUnitId(lineId: string, index: number): string {
  return JSON.stringify([lineId, index]);
}

export function expandCart(cart: Cart): CartUnit[] {
  validateCart(cart);
  const units = cart.lines.flatMap((line) =>
    Array.from({ length: line.quantity }, (_, index) => ({
      id: cartUnitId(line.id, index),
      lineId: line.id,
      productId: line.productId,
      category: line.category,
      unitPriceMinor: line.unitPriceMinor,
    })),
  );
  return units.sort((a, b) => compareIds(a.id, b.id));
}

export function compareIds(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function subtotal(units: readonly CartUnit[]): number {
  return units.reduce((total, unit) => total + unit.unitPriceMinor, 0);
}
