# Promotion and Pricing Engine

Find the lowest valid price for a cart when item discounts, bundles,
cheapest-free Buy X Get Y and order discounts can compete. The engine
prices in integer minor units, records how it allocated each discount
and supports exact quote replay. The API confirms purchases against
trusted customer history, including Nth visits and 30-day cooldowns,
and can simulate unpublished rules against completed orders.

The stack is Node.js 24, strict TypeScript, Fastify, PostgreSQL, Drizzle,
Docker Compose, Nginx, Vitest, fast-check and k6. The pricing engine is
pure TypeScript. PostgreSQL supplies the active rule version and customer
history and persists quotes and purchases. Nginx routes to two backend
replicas.

## Start the service

With Docker and the Compose plugin, run from the repository root.

```sh
cp .env.example .env
docker compose up --build --wait
curl --fail http://localhost:3000/health
```

Compose starts PostgreSQL, two replicas and Nginx. The backends apply
four migrations at startup using a PostgreSQL advisory lock. Health
reports process liveness. Local database defaults are in `.env.example`.
Use `docker compose down` to stop the services and keep the named data
volume.

To run one backend directly, install Node.js 24 or later, start only the
Compose database or configure a PostgreSQL `DATABASE_URL` in `.env`,
then run:

```sh
docker compose up -d --wait db
npm ci
npm run build
npm start
```

The direct server defaults to `127.0.0.1:3000`. Use a fresh checkout and
a disposable database when running the assessment.

## API workflow

| Endpoint | Purpose |
|---|---|
| `GET /health` | Process liveness |
| `POST /rules/versions` | Create an immutable version from a complete `rules` array |
| `GET /rules/versions/:id` | Read stored rule version |
| `POST /rules/versions/:id/publish` | Activate a version across both replicas |
| `GET /rules/active` | Read the authoritative active version |
| `POST /customers` and `GET /customers/:id` | Create or retrieve a customer |
| `POST /quotes` | Price and persist a cart, optionally with `customerId` |
| `GET /quotes/:id` and `GET /quotes/:id/replay` | Retrieve or exactly replay a persisted quote |
| `POST /quotes/:id/redeem` | Confirm purchase with an `Idempotency-Key` and optional `branchId` |
| `GET /orders/:id` | Retrieve a completed purchase |
| `POST /rules/versions/:id/simulate` | Compare historical purchases against a draft |

The following commands price a $20 shirt with a 10% discount, replay
the quote, and confirm it for an identified customer. Run them with
Node.js 24 available on the shell's path.

```sh
BASE=http://localhost:3000
json_id() { node -pe 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).id'; }

VERSION_ID=$(curl -fsS "$BASE/rules/versions" -H 'Content-Type: application/json' \
  -d '{"rules":[{"id":"shirt-10","type":"percentage","basisPoints":1000,"selector":{"kind":"product","productId":"shirt"},"priority":0,"stackable":true}]}' | json_id)
curl -fsS -X POST "$BASE/rules/versions/$VERSION_ID/publish"

CUSTOMER_ID=$(curl -fsS "$BASE/customers" -H 'Content-Type: application/json' -d '{}' | json_id)
QUOTE_ID=$(curl -fsS "$BASE/quotes" -H 'Content-Type: application/json' \
  -d "{\"customerId\":\"$CUSTOMER_ID\",\"cart\":{\"lines\":[{\"id\":\"line-1\",\"productId\":\"shirt\",\"category\":\"clothing\",\"quantity\":1,\"unitPriceMinor\":2000}]}}" | json_id)
curl -fsS "$BASE/quotes/$QUOTE_ID/replay"
curl -fsS "$BASE/quotes/$QUOTE_ID/redeem" \
  -H "Idempotency-Key: confirm-$QUOTE_ID" -H 'Content-Type: application/json' -d '{}'
```

The service checks eligibility again inside the confirmation
transaction using the quote's immutable rule version. Quotes expire
after 15 minutes. If commercial terms change, HTTP 409 contains a
replacement quote for the customer to review. To accept it, confirm its
ID with a new idempotency key. A retry with the original key and
request returns its recorded result. Refund calculations use the
original allocated net unit prices and are exposed as engine functions.

## Promotion rule JSON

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

## Verify the assessment

```sh
npm ci
npm test
npm run typecheck
npm run build
npm run assessment:golden
npm run --silent assessment:quick > assessment-quick.json
```

Quick mode exercises in-process evidence and marks PostgreSQL and
distributed checks skipped. To include PostgreSQL in Vitest, run:

```sh
TEST_DATABASE_URL=postgresql://pricing:pricing@127.0.0.1:5432/postgres npm test
```

With the disposable Compose stack running on its default ports, full
mode additionally checks PostgreSQL, both replicas and recovery. It
writes test data and restarts the backend and PostgreSQL services.

```sh
TEST_DATABASE_URL=postgresql://pricing:pricing@127.0.0.1:5432/postgres \
  npm run --silent assessment:full > assessment-full.json
```

The [assessment report](docs/assessment-verification.md) gives the
compliance matrix. The 40 golden carts in
`harness/assessment/golden-cases.ts` include eight greedy
counterexamples. The independent checker reconstructs candidate and
pricing constraints and uses exhaustive subsets for bounded cases.

```sh
npm run --silent assessment:generate -- random --seed 7265 --index 10 --count 1
npm run --silent assessment:check -- evidence.json
```

The checker takes an evidence file or stdin. Pricing evidence supplies
`kind: "pricing"`, `inputs` and `result`. Optional fields include
`exact`, paired `repeated` and `reordered` results and refund history.
Historical evidence uses `kind: "historical"` and `args` containing
the quote, rule version and replay. Purchase evidence uses
`kind: "purchase"` and `records` containing orders, quotes, versions,
visits and redemptions.

## Historical rule simulation

Create an immutable draft with `POST /rules/versions`, then use its ID
directly. For example, this replaces the historical rules with one $1
discount per matching shirt for the purpose of the comparison.

```sh
DRAFT_ID=$(curl -fsS http://localhost:3000/rules/versions \
  -H 'Content-Type: application/json' \
  -d '{"rules":[{"id":"shirt-100","type":"fixed","priority":1,"stackable":true,"selector":{"kind":"product","productId":"shirt"},"amountMinor":100}]}' \
  | node -pe 'JSON.parse(require("node:fs").readFileSync(0,"utf8")).id')

curl -fsS "http://localhost:3000/rules/versions/$DRAFT_ID/simulate" \
  -H 'Content-Type: application/json' \
  -d '{"from":"2026-01-01T00:00:00Z","to":"2026-01-04T00:00:00Z","maxOrders":40}'
```

For one completed shirt order originally priced at 1,000 minor units
with no discount, the response includes these fields and an entry in
`details` with the order ID, original version, confirmation timestamp,
and its original and simulated totals and discounts.

```json
{
  "examined": 1,
  "simulated": 1,
  "skipped": 0,
  "hasMore": false,
  "originalRevenueMinor": "1000",
  "simulatedRevenueMinor": "900",
  "originalTotalDiscountMinor": "0",
  "simulatedTotalDiscountMinor": "100",
  "revenueDifferenceMinor": "-100",
  "revenueDifferencePercent": "-10.00",
  "changed": { "increased": 0, "decreased": 1, "unchanged": 0 }
}
```

- The range includes `from` and excludes `to`. It accepts UTC
  timestamps with seconds and optional three-digit milliseconds and must
  span at most 366 days. Supply an integer `maxOrders` from 1 to 40.
  Orders are examined by confirmation time then ID. `hasMore` signals
  additional matching orders outside this sample.
- The original cart comes from the immutable quote linked to the order.
  The price and timestamp come from the confirmed order. Confirmation
  serializes each customer's purchases, and commits the order, visit and
  redemptions together. Simulation reads that ledger strictly before the
  confirmation timestamp in a read-only PostgreSQL snapshot. This
  preserves visits that happened between quote and confirmation and
  excludes the purchase's own visit and redemption. Proposed cooldowns
  use the actual redemption history of the same rule IDs across versions.
- This is a static counterfactual. Each order uses actual recorded
  customer history. Earlier simulated orders do not change the inputs
  to later ones, and the result does not predict what customers would
  buy under different prices. Reconstruction assumes complete immutable
  purchase history. Imported records need equivalent historical inputs.
  A missing or mismatched confirmation visit, unsupported historical
  algorithm, or unavailable original totals is reported as
  `historical_inputs_unavailable`.
- Aggregates cover only successful comparisons, including the original
  amounts, and are exact decimal strings so sums beyond JavaScript's
  safe integer range remain representable. The percentage measures
  `(simulated - original) / original`, rounded to two decimal places,
  with `null` for zero original revenue. An empty range returns zero
  counts and amounts. A missing draft returns HTTP 404.
- One simulation can run per replica. Extra requests receive HTTP 429.
  The service yields between orders, applies a two-second SQL statement
  timeout, and stops starting orders after a two-second processing
  window. A single order runs synchronously within existing generation
  and search budgets and may finish after that window. Skipped rows
  carry a reason, including budget exhaustion. A database failure
  fails the request. The simulation never persists a quote or mutates
  publication, orders, visits, or redemptions.

### Reproducing the generated checks

`tests/pricing.property.test.ts` uses fast-check to run 1,500 financial
cases and 500 smaller cases with an independent exhaustive comparison
of both the price and selected application IDs. All 2,000 check monetary
invariants, deterministic repricing, reversed rule ordering and full
refund reconciliation in two valid unit sequences. The generators vary
quantities, rounding, offer types, eligibility, exclusivity and stacking.
A generation or search-budget failure fails the property.

```sh
npm test -- tests/pricing.property.test.ts
TEST_DATABASE_URL=postgresql://pricing:pricing@127.0.0.1:5432/postgres \
  npm test -- tests/simulation-api.integration.test.ts

# Copy the seed, path and matching test name from the fast-check failure.
FC_SEED=900502 FC_PATH='REPLACE_WITH_REPORTED_PATH' \
  npm test -- tests/pricing.property.test.ts -t '500 small cases'
```

Default seeds are `901501` and `900502`. See the
[assessment compliance matrix](docs/assessment-verification.md) and
[JSON evidence](docs/assessment-verification.json) for verification

## Sustained performance

Export or check out the repository on both machines. Start the application
on the deployment host and wait for all services to be healthy.

```sh
cp .env.example .env
docker compose up --build --wait
```

From a separate host with k6 installed and network access to the
deployment's Nginx endpoint, run the following against a disposable
assessment database. The harness publishes its 500-rule fixture and
persists quotes. Replace the example URL with the deployment address.

```sh
BASE_URL=http://pricing-host:3000 RATES=200 WARMUP_SECONDS=12 STAGE_SECONDS=60 \
  k6 run --quiet harness/phase7-load.js > assessment-sustained.json
```

The workload uses the same 30-line cart and 500-rule fixture as Phase 8A.
The report separates validated successes, failed started requests, dropped
iterations and search-budget failures. Keep PostgreSQL durability enabled
for comparison. Record the deployment and load-generator resources with
the report.

Both runs offered 200 requests/s for 60 measured seconds after a
12-second warm-up, using 30 cart lines and 500 active rules.

| Run | Successful requests/s | Successful quote p95 | Dropped iterations | Failed started requests |
| --- | ---: | ---: | ---: | ---: |
| Phase 8A Cloud | 136.583 | 5,621.819 ms | 3,798 | 0 |
| Phase 10C local | 91.833 | 7,895.391 ms | 6,483 | 8 |

Both runs recorded zero search-budget failures. The targets of 200
successful requests/s and p95 below 50 ms remain unmet. In the local run,
k6 and the application shared laptop resources. The benchmark collected
zero profiling samples. The observed pool counts of 10 active and 190
waiting suggest database connection contention as a possible local
bottleneck. Cloud profiling measured 5,329.461 ms p95 pool acquisition
and sampled PostgreSQL WAL write and sync waits. See the
[local benchmark export](assessment-sustained-local.json) and
[verification report](docs/assessment-verification.md).

## Verification and limitations

- The Phase 10D local full assessment returned `ok: true`. TypeScript
  checking and the application build passed. All 170 automated tests
  passed with real PostgreSQL, zero failures and zero skips, including
  12 negative checker tests. All 40 golden carts passed, including eight
  greedy counterexamples. The host suite ran on Node.js v22.14.0.
- The distributed checks passed publication, replica consistency,
  200 exact historical quote replays and restart recovery. Each of three
  rounds of 200 concurrent redemption requests produced one purchase,
  one restricted redemption and 199 replacement quotes.
- Both backend containers ran Node.js v24.23.0 on image `b28c9d8bc65f`.
  All four Compose services were healthy after recovery and the health
  endpoint returned `{"status":"ok"}`. The local no-cache Dockerfile build
  is verified by the completed Buildx record and matching image digest.
  A separate-host Compose build remains unverified.
- Nginx diagnostic quote p95 was 15.083 ms over 25 probes. The sustained
  200 requests/s workload is measured by the separate 60-second k6 runs
  above. Both sustained targets remain unmet. See the
  [full assessment export](assessment-full-local.json) and
  [verification report](docs/assessment-verification.md).

- Exact candidate generation and search have explicit budgets. A request
  can fail when combinations grow too large. Simulation compares the
  recorded order sample and depends on complete immutable history.
- The API is for assessment use. Authentication, payments, persistent
  refunds, a frontend and managed PostgreSQL failover are outside scope.

With one additional week, first rerun the durable load on separate
application and k6 hosts while collecting per-process CPU, PostgreSQL
statement and WAL timings. Use those measurements to tune the
connection pool and reduce measured quote-write overhead, and rerun the
same correctness checks and 60-second test after each change.
