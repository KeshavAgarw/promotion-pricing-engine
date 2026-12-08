# Promotion and Pricing Engine

Phase 1 provides a Fastify service and a PostgreSQL connection through Drizzle. The server runs a schema-free `SELECT 1` at startup. `GET /health` reports process liveness and returns HTTP 200 with `{"status":"ok"}`. Health tests build the Fastify app directly and use request injection.

## Run with Docker Compose

Requires Docker with the Compose plugin. From the project directory, run:

```sh
cp .env.example .env
docker compose up --build --wait
curl --fail http://localhost:3000/health
```

Compose defaults to local development credentials and persists PostgreSQL data in a named volume. Run `docker compose down` to stop the services. If you change the published port in `.env`, use that port for the health request.

## Run the app with Node.js

Requires Node.js 24 or later and a running PostgreSQL instance. Use `docker compose up -d --wait db` to start PostgreSQL only, or set `DATABASE_URL` in `.env` to your PostgreSQL connection string. Use URL encoding for reserved characters in database connection URLs. For Compose credential overrides, use URL-safe characters.

```sh
cp .env.example .env
npm ci
npm run build
npm start
```

The app listens on `127.0.0.1:3000` by default when started with Node.js. `HOST` and `PORT` can be set in `.env`. Keep `DATABASE_URL` in sync if you change PostgreSQL credentials or its published port.

## Checks

```sh
npm ci
npm test
npm run typecheck
npm run build
```

## Project layout

- `src/app.ts` builds the Fastify app. `src/server.ts` opens the database connection, starts HTTP, and closes resources on shutdown.
- `src/routes/` contains HTTP routes. `src/db/` contains the Drizzle and PostgreSQL pool setup.
- `src/engine/`, `src/services/`, and `src/types/` are reserved for later phases.
- `tests/` contains automated tests. `harness/` is reserved for future harness code.

## Phase 2 promotion candidates

Call `generatePromotionCandidates(cart, rules, context)` from
`src/engine/candidate-generator.ts`. It returns candidates with potential
savings and the first applicable rejection reason for each rule that
produces no candidate. Invalid inputs and exceeded limits throw errors.

- `src/types/cart.ts` defines the cart, its lines, and the individual units.
  Each line has an ID, product ID, category, quantity, and unit price.
- `src/types/promotion.ts` defines the JSON rule forms and the candidate
  records that a future optimiser can consume.
- `src/types/pricing.ts` defines the supplied pricing timestamp and optional
  customer history. The engine reads this snapshot without modifying it.
- `src/engine/validation.ts` checks runtime inputs. `cart.ts` expands lines
  into units with IDs based on the line ID and zero-based unit index.
- `src/engine/rule-matcher.ts` matches product or category selectors and
  evaluates customer conditions. `money.ts` calculates exact savings.
- `src/engine/candidate-generator.ts` enumerates the valid applications
  and records which units each application uses.

### JSON rule examples

All rules have an `id`, integer `priority`, and boolean `stackable`.
Rules can also specify an `exclusivityGroup` and an `eligibility` object.

```json
[
  {
    "id": "shirt-40", "priority": 10, "stackable": true,
    "type": "percentage", "selector": {"kind": "product", "productId": "shirt"},
    "basisPoints": 4000
  },
  {
    "id": "clothing-5", "priority": 5, "stackable": false,
    "type": "fixed", "selector": {"kind": "category", "category": "clothing"},
    "amountMinor": 500, "exclusivityGroup": "clothing-sale"
  },
  {
    "id": "free-cap", "priority": 10, "stackable": true,
    "type": "buyXGetY",
    "buy": {"selector": {"kind": "product", "productId": "shirt"}, "quantity": 2},
    "reward": {"selector": {"kind": "product", "productId": "cap"}, "quantity": 1}
  },
  {
    "id": "outfit", "priority": 10, "stackable": true,
    "type": "bundle", "bundlePriceMinor": 2500,
    "items": [
      {"selector": {"kind": "product", "productId": "shirt"}, "quantity": 1},
      {"selector": {"kind": "product", "productId": "cap"}, "quantity": 1}
    ]
  },
  {
    "id": "visit-reward", "priority": 10, "stackable": true,
    "type": "spendThreshold", "thresholdMinor": 5000,
    "discount": {"type": "fixed", "amountMinor": 1000},
    "eligibility": {"nthVisitInMonth": 2, "oncePer30Days": true}
  }
]
```

Selectors use exact, case-sensitive product IDs or categories. Threshold
benefits accept either a fixed amount or a percentage. Customer conditions
can be attached to any rule type and are combined with AND.

### Pricing assumptions

- **Units and money.** A line with quantity two produces two distinct units,
  even if the product and price are identical. All prices and savings use
  integer minor units in one currency. Percentages use 1 to 10,000 basis
  points. Savings round down per priced unit or once on the order subtotal.
  Fixed discounts are capped at the applicable price. The engine emits
  only positive savings.
- **Buy X Get Y.** Each candidate reserves distinct qualifying units, then
  takes the cheapest eligible reward units remaining in the original cart
  snapshot. All ties at the last reward price are retained. If a qualifier
  and a reward can swap roles, the reward must be the cheaper of the two
  or the same price. Qualification uses original units and prices for
  every candidate. The available reward set is evaluated at generation time.
- **Bundles.** A bundle uses distinct units to fill the declared quantities.
  Its savings are the original sum of those units minus the bundle price.
  Different memberships are kept, and slot assignments consuming the same
  units are deduplicated.
- **Thresholds.** The threshold is inclusive and uses the original subtotal
  before discounts. The threshold candidate has order scope and consumes
  no individual units. A future optimiser will decide which order and
  unit candidates can be applied together.
- **History.** The current quote counts as the current visit. Each history
  entry is one completed visit, and only entries strictly before pricing
  in the same UTC calendar month count. The visit must be exactly Nth.
  The cooldown uses the same stable rule ID, starts at the redemption
  instant, and ends after 30 periods of 24 hours. At exactly 30 days the
  rule is eligible. Future history does not affect the supplied snapshot.
  Timestamps use UTC ISO strings with seconds and optional three-digit
  milliseconds.
- **Repeatability and stacking.** Unit discounts, Buy X Get Y and bundles
  can produce repeatable applications on disjoint units. Order thresholds
  and cooldown-restricted rules carry a one-application-per-rule limit for
  the quote. Candidates retain priority, stackability, and exclusivity
  metadata for the future optimiser. Candidate generation does not
  enforce final combination or allocation rules.
- **Determinism and limits.** Candidate and rejection ordering is stable
  across equivalent input orderings. Rejections check customer conditions
  first, then cart requirements, then positive savings. Bundle and Buy X
  Get Y enumeration can grow combinatorially. Inputs are capped at 100
  cart units and a safe-integer cart subtotal. A call exceeding 100,000
  generation steps fails explicitly without returning partial results.

For two $20 shirts and a $10 cap, the `free-cap` candidate consumes all
three units and saves $10. The `shirt-40` rule emits two candidates worth
$8 each, one per shirt. Phase 3 will use the overlapping unit IDs to
compare the free-cap candidate with the pair of shirt candidates.
