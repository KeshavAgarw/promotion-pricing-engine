import type { Cart } from '../../src/types/cart.js';
import type { RefundRequest } from '../../src/types/breakdown.js';
import type { PricingContext, CustomerContext } from '../../src/types/pricing.js';
import type { PromotionRule, UnitSelector } from '../../src/types/promotion.js';

export const GOLDEN_TIME = '2026-03-15T12:00:00Z';
export const product = (productId: string): UnitSelector => ({ kind: 'product', productId });
export const category = (category: string): UnitSelector => ({ kind: 'category', category });
export const item = (id: string, unitPriceMinor: number, quantity = 1, productId = id, category = 'general') =>
  ({ id, productId, category, quantity, unitPriceMinor });
export const fixed = (id: string, selector: UnitSelector, amountMinor: number) =>
  ({ id, type: 'fixed' as const, selector, amountMinor, priority: 0, stackable: true });
export const percent = (id: string, selector: UnitSelector, basisPoints: number) =>
  ({ id, type: 'percentage' as const, selector, basisPoints, priority: 0, stackable: true });
export const bundle = (id: string, bundlePriceMinor: number, ...products: string[]) =>
  ({ id, type: 'bundle' as const, bundlePriceMinor, items: products.map((p) => ({ selector: product(p), quantity: 1 })),
    priority: 0, stackable: true });
export const free = (id: string, buy: string, reward: string, quantity = 1) =>
  ({ id, type: 'buyXGetY' as const, buy: { selector: product(buy), quantity },
    reward: { selector: product(reward), quantity: 1 }, priority: 0, stackable: true });
export const order = (id: string, thresholdMinor: number, amountMinor: number) =>
  ({ id, type: 'spendThreshold' as const, thresholdMinor,
    discount: { type: 'fixed' as const, amountMinor }, priority: 0, stackable: true });
export const history = (completedVisits: string[] = [], redemptions: CustomerContext['redemptions'] = []): CustomerContext =>
  ({ customerId: 'golden-customer', completedVisits, redemptions });

interface Extras {
  customer?: CustomerContext;
  greedyTotal?: number;
  rejections?: readonly (readonly [rule: string, reason: string])[];
  lineDiscounts?: readonly number[];
  unitDiscounts?: readonly number[];
  refund?: { request: RefundRequest; refundMinor: number };
}

function build(
  id: string, description: string, lines: Cart['lines'], rules: readonly PromotionRule[],
  subtotal: number, discount: number, applications: readonly (readonly [ruleId: string, savings: number])[],
  explanation: string, extras: Extras = {},
) {
  const { customer, ...expectedExtras } = extras;
  const context: PricingContext = { pricedAt: GOLDEN_TIME, ...(customer ? { customer } : {}) };
  return {
    id, description, cart: { lines }, rules, context, explanation,
    expected: {
      originalSubtotalMinor: subtotal, totalDiscountMinor: discount, finalTotalMinor: subtotal - discount,
      applications, ...expectedExtras,
    },
  };
}

export type GoldenCase = ReturnType<typeof build>;
const shirt40 = percent('shirt40', product('shirt'), 4_000);
const visit = { ...fixed('visit', product('a'), 100), eligibility: { nthVisitInMonth: 2 } };
const once = { ...fixed('once', product('a'), 120), eligibility: { oncePer30Days: true } };

// Self-authored fixtures. All subtotals, savings, selections, and optional
// allocation/refund expectations below were reasoned from the rules.
export const goldenCases: readonly GoldenCase[] = [
  build('G01', 'No offers', [item('a', 1000)], [], 1000, 0, [], 'A single full-price item.'),
  build('G02', 'Unmatched product', [item('a', 1000)], [fixed('wrong', product('b'), 200)],
    1000, 0, [], 'The product identifier is absent.', { rejections: [['wrong', 'no_matching_units']] }),
  build('G03', 'Percentage by product', [item('a', 1000), item('b', 700)], [percent('ten', product('a'), 1000)],
    1700, 100, [['ten', 100]], 'Only the first product gets ten percent.'),
  build('G04', 'Percentage by category', [item('a', 1200, 1, 'a', 'sale'), item('b', 800, 1, 'b', 'sale')],
    [percent('quarter', category('sale'), 2500)], 2000, 500, [['quarter', 300], ['quarter', 200]],
    'Both units match the category and each gets one quarter.'),
  build('G05', 'Fixed amount per unit', [item('a', 400, 3)], [fixed('off', product('a'), 75)],
    1200, 225, [['off', 75], ['off', 75], ['off', 75]], 'Each of the three units saves 75.',
    { lineDiscounts: [225], unitDiscounts: [75, 75, 75] }),
  build('G06', 'Fixed discount capped at price', [item('a', 85)], [fixed('off', product('a'), 200)],
    85, 85, [['off', 85]], 'Only the 85-unit price can be removed.'),
  build('G07', 'Percentage rounds down per unit', [item('a', 199, 2)], [percent('ten', product('a'), 1000)],
    398, 38, [['ten', 19], ['ten', 19]], 'Each 19.9-unit saving rounds down to 19.'),
  build('G08', 'Free unit has zero percentage savings', [item('a', 0), item('b', 90)], [percent('zero', product('a'), 5000)],
    90, 0, [], 'Half of zero cannot improve the price.', { rejections: [['zero', 'no_savings']] }),
  build('G09', 'Cheapest eligible reward', [item('shirt', 600), item('cheap', 200, 1, 'cap'), item('dear', 300, 1, 'cap')],
    [free('free', 'shirt', 'cap')], 1100, 200, [['free', 200]], 'The unreserved cheaper cap must be the reward.',
    { unitDiscounts: [0, 200, 0] }),
  build('G10', 'Repeated Buy X Get Y', [item('shirt', 500, 2), item('cap', 200, 2)], [free('free', 'shirt', 'cap')],
    1400, 400, [['free', 200], ['free', 200]], 'Two disjoint qualifier/reward pairs fit.',
    { unitDiscounts: [0, 0, 200, 200] }),
  build('G11', 'Missing Buy X qualifier', [item('shirt', 500), item('cap', 200)], [free('free', 'shirt', 'cap', 2)],
    700, 0, [], 'The second required shirt is absent.', { rejections: [['free', 'insufficient_units']] }),
  build('G12', 'Bundle reaches fixed package price', [item('a', 600), item('b', 400)], [bundle('pack', 750, 'a', 'b')],
    1000, 250, [['pack', 250]], 'Bundle removes 250, divided in the ratio 600:400.', { unitDiscounts: [150, 100] }),
  build('G13', 'Bundle cannot fill both slots from one unit', [item('a', 400)], [bundle('pack', 200, 'a', 'a')],
    400, 0, [], 'A single unit cannot satisfy two slots.', { rejections: [['pack', 'insufficient_units']] }),
  build('G14', 'Order threshold equality', [item('a', 1000)], [order('threshold', 1000, 100)],
    1000, 100, [['threshold', 100]], 'Equality qualifies the order.'),
  build('G15', 'Order threshold missed by one', [item('a', 999)], [order('threshold', 1000, 100)],
    999, 0, [], 'The subtotal falls short.', { rejections: [['threshold', 'threshold_not_met']] }),
  build('G16', 'Order percentage', [item('a', 350), item('b', 650)],
    [{ ...order('order10', 500, 1), discount: { type: 'percentage', basisPoints: 1000 } }],
    1000, 100, [['order10', 100]], 'Ten percent of the order gives 35 and 65.',
    { unitDiscounts: [35, 65] }),
  build('G17', 'Nth visit qualifies in UTC month', [item('a', 500)], [visit], 500, 100, [['visit', 100]],
    'A February visit is excluded; one March visit makes this the second.',
    { customer: history(['2026-02-28T23:59:59Z', '2026-03-01T00:00:00Z']) }),
  build('G18', 'Nth visit rejects too-early customer', [item('a', 500)], [visit], 500, 0, [],
    'There is no completed visit this month.',
    { customer: history(), rejections: [['visit', 'nth_visit_not_met']] }),
  build('G19', 'Nth visit rejects too-late customer', [item('a', 500)], [visit], 500, 0, [],
    'Two previous March visits make this the third.',
    { customer: history(['2026-03-01T00:00:00Z', '2026-03-02T00:00:00Z']), rejections: [['visit', 'nth_visit_not_met']] }),
  build('G20', 'Anonymous shopper cannot receive restricted benefit', [item('a', 500)], [once],
    500, 0, [], 'The required customer context is absent.', { rejections: [['once', 'customer_required']] }),
  build('G21', 'Cooldown still active one millisecond early', [item('a', 500)], [once], 500, 0, [],
    'The previous use is less than 30 exact days old.',
    { customer: history([], [{ ruleId: 'once', redeemedAt: '2026-02-13T12:00:00.001Z' }]), rejections: [['once', 'cooldown_active']] }),
  build('G22', 'Cooldown ends at exactly thirty days', [item('a', 500)], [once], 500, 120, [['once', 120]],
    'Exactly 30 elapsed days qualifies.',
    { customer: history([], [{ ruleId: 'once', redeemedAt: '2026-02-13T12:00:00Z' }]) }),
  build('G23', 'Cooldown is specific to stable rule identity', [item('a', 500)], [once], 500, 120, [['once', 120]],
    'A redemption of an unrelated promotion is irrelevant.',
    { customer: history([], [{ ruleId: 'other', redeemedAt: '2026-03-14T12:00:00Z' }]) }),
  build('G24', '10 percent and 15 percent share an exclusivity group', [item('a', 1000)], [
    { ...percent('ten', product('a'), 1000), exclusivityGroup: 'offer' },
    { ...percent('fifteen', product('a'), 1500), exclusivityGroup: 'offer' },
  ], 1000, 150, [['fifteen', 150]], 'Only one rule from the group is permitted, so 15 percent wins.',
  { rejections: [['ten', 'exclusive_with']] }),
  build('G25', 'Priority breaks a price tie', [item('a', 500)], [
    { ...fixed('a-low', product('a'), 100), stackable: false },
    { ...fixed('z-high', product('a'), 100), stackable: false, priority: 5 },
  ], 500, 100, [['z-high', 100]], 'The higher priority wins even with the later ID.',
  { rejections: [['a-low', 'tie_break']] }),
  build('G26', 'Stable rule ID breaks equal-priority tie', [item('a', 500)], [
    { ...fixed('b', product('a'), 100), stackable: false },
    { ...fixed('a', product('a'), 100), stackable: false },
  ], 500, 100, [['a', 100]], 'With equal savings and priority, a sorts before b.',
  { rejections: [['b', 'tie_break']] }),
  build('G27', 'Stackable discounts on the same unit', [item('a', 100)], [
    fixed('first', product('a'), 75), fixed('second', product('a'), 50),
  ], 100, 100, [['first', 75], ['second', 25]], 'Apply 75 first; only 25 remains for the second offer.',
  { unitDiscounts: [100] }),
  build('G28', 'Order allocation and 666-minor-unit partial refund', [item('a', 1000), item('b', 1000), item('c', 1000)],
    [order('order', 2000, 1000)], 3000, 1000, [['order', 1000]],
    'Floor shares are 333; the final line gets the spare minor unit and refunds its paid 666.',
    { lineDiscounts: [333, 333, 334], refund: { request: { type: 'line', lineId: 'c' }, refundMinor: 666 } }),
  build('G29', 'Order allocation follows item discounts', [item('a', 100), item('b', 200)],
    [fixed('item', product('a'), 50), order('order', 300, 100)], 300, 150,
    [['item', 50], ['order', 100]], 'After the item offer, weights are 50:200. Threshold uses original subtotal.',
    { unitDiscounts: [70, 80] }),
  build('G30', 'Quantity refund selects earliest unrefunded unit', [item('a', 100, 2)], [order('order', 1, 1)],
    200, 1, [['order', 1]], 'Second unit gets the extra minor unit; first unit is returned.',
    { unitDiscounts: [0, 1], refund: { request: { type: 'lineQuantity', lineId: 'a', quantity: 1 }, refundMinor: 100 } }),
  build('G31', 'Free reward refunds zero', [item('shirt', 500), item('cap', 200)], [free('free', 'shirt', 'cap')],
    700, 200, [['free', 200]], 'The reward has net zero.',
    { refund: { request: { type: 'line', lineId: 'cap' }, refundMinor: 0 } }),
  build('G32', 'Order ignores zero-priced unit weights', [item('free', 0), item('paid', 80)], [order('cover', 1, 100)],
    80, 80, [['cover', 80]], 'The invoice is fully covered, with nothing allocated to the free line.',
    { unitDiscounts: [0, 80] }),
  build('G33', 'Two $20 shirts and a $10 cap', [item('shirt', 2000, 2), item('cap', 1000)],
    [shirt40, free('free-cap', 'shirt', 'cap', 2)], 5000, 1600, [['shirt40', 800], ['shirt40', 800]],
    'Greedy takes the 1000 cap offer and reserves both qualifiers. Two 800 shirt savings are better.',
    { greedyTotal: 4000, rejections: [['free-cap', 'unit_conflict']] }),
  build('G34', 'One pair blocks two compatible bundles', ['a', 'b', 'c', 'd'].map((id) => item(id, 100)),
    [bundle('ab', 40, 'a', 'b'), bundle('ac', 100, 'a', 'c'), bundle('bd', 100, 'b', 'd')],
    400, 200, [['ac', 100], ['bd', 100]], 'The large bundle saves 160, but the two alternate pairings save 200.',
    { greedyTotal: 240 }),
  build('G35', 'Non-stackable order offer versus disjoint unit savings', [item('a', 100), item('b', 100)],
    [{ ...order('order', 1, 100), stackable: false }, fixed('a', product('a'), 60), fixed('b', product('b'), 60)],
    200, 120, [['a', 60], ['b', 60]], 'The non-stackable order blocks even unrelated items.',
    { greedyTotal: 100 }),
  build('G36', 'Exclusivity allows repeats of the winning rule', [item('a', 100, 2), item('b', 100)], [
    { ...fixed('repeat', product('a'), 60), exclusivityGroup: 'group' },
    { ...fixed('single', product('b'), 100), exclusivityGroup: 'group' },
  ], 300, 120, [['repeat', 60], ['repeat', 60]], 'The disjoint 100 claims the group, but two 60 applications of one rule are allowed.',
  { greedyTotal: 200 }),
  build('G37', 'Cooldown slot belongs on the smaller eligible unit', [
    item('a', 100, 1, 'a', 'eligible'), item('b', 80, 1, 'b', 'eligible'), item('c', 120),
  ], [
    { ...fixed('limited', category('eligible'), 100), eligibility: { oncePer30Days: true } },
    bundle('bundle', 135, 'a', 'c'),
  ], 300, 165, [['bundle', 85], ['limited', 80]], 'Using the one customer slot on b leaves a and c available as a bundle.',
  { greedyTotal: 200, customer: history() }),
  build('G38', 'Clipped stack wastes an exclusivity group', [item('a', 100), item('b', 100)], [
    fixed('base', product('a'), 95),
    { ...fixed('clipped', product('a'), 80), exclusivityGroup: 'group' },
    { ...fixed('alternate', product('b'), 70), exclusivityGroup: 'group' },
  ], 200, 165, [['alternate', 70], ['base', 95]], 'The nominal 80 saves only the remaining five and blocks a 70 offer.',
  { greedyTotal: 100 }),
  build('G39', 'Reserve cheap reward to unlock dear reward', [
    item('shirt', 100), item('cheap', 30, 1, 'cap'), item('dear', 120, 1, 'cap'),
  ], [free('free', 'shirt', 'cap'), fixed('reserve', product('cap'), 20)],
  250, 140, [['free', 120], ['reserve', 20]], 'An item offer on the cheaper cap enables the expensive cap reward.',
  { greedyTotal: 200, unitDiscounts: [0, 20, 120] }),
  build('G40', 'Repeated non-stackable item rule beats one stackable application', [
    item('a', 100), item('b', 100, 2),
  ], [
    fixed('single', product('a'), 85), { ...fixed('standalone', product('b'), 60), stackable: false },
  ], 300, 120, [['standalone', 60], ['standalone', 60]], 'The standalone rule can repeat on distinct units but excludes the other rule.',
  { greedyTotal: 215 }),
];
