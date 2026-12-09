const metadata = { stackable: true, priority: 0 };
const product = (index) => ({ kind: 'product', productId: `item-${index}` });
const price = (index) => 1000 + 25 * index;
const cart = { lines: Array.from({ length: 30 }, (_, index) => ({
  id: `line-${index}`, productId: product(index).productId, category: 'catalog',
  quantity: 1, unitPriceMinor: price(index),
})) };

export function phase7Fixture() {
  const rules = Array.from({ length: 496 }, (_, index) => ({
    ...metadata, id: `offer-${index}`, selector: product(index < 25 ? index : index + 30),
    ...(index % 2 ? { type: 'percentage', basisPoints: 500 } : { type: 'fixed', amountMinor: 50 + index % 100 }),
  }));
  rules.push(
    { ...metadata, id: 'bundle-a', type: 'bundle', bundlePriceMinor: 2200,
      items: [25, 26].map((index) => ({ selector: product(index), quantity: 1 })) },
    { ...metadata, id: 'bundle-b', type: 'bundle', bundlePriceMinor: 2250,
      items: [26, 27].map((index) => ({ selector: product(index), quantity: 1 })) },
    { ...metadata, id: 'free-item', type: 'buyXGetY', buy: { selector: product(28), quantity: 1 },
      reward: { selector: product(29), quantity: 1 } },
    { ...metadata, id: 'order', type: 'spendThreshold', thresholdMinor: 25_000,
      discount: { type: 'fixed', amountMinor: 101 } },
  );
  const savings = rules.slice(0, 25).reduce((total, rule, index) =>
    total + (rule.type === 'fixed' ? rule.amountMinor : Math.floor(price(index) / 20)), 0);
  const expectedTotal = cart.lines.reduce((total, line) => total + line.unitPriceMinor, 0)
    - savings - (price(25) + price(26) - 2200) - price(29) - 101;
  return { cart, rules, expectedTotal };
}
