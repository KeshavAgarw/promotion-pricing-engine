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
  evaluates rewards using original unit prices. All ties at the last reward
  price are retained. A more expensive reward is conditional on other selected
  applications reserving every cheaper eligible unit left outside the
  candidate. If a qualifier and a reward can swap roles, the reward must be
  the cheaper of the two or the same price.
- **Bundles.** A bundle uses distinct units to fill the declared quantities.
  Its savings are the original sum of those units minus the bundle price.
  Different memberships are kept, and slot assignments consuming the same
  units are deduplicated.
- **Thresholds.** The threshold is inclusive and uses the original subtotal
  before discounts. The threshold candidate has order scope and consumes
  no individual units. The optimiser caps its nominal savings at the
  remaining subtotal after unit discounts.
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
$8 each, one per shirt. Phase 3 uses the overlapping unit IDs to choose
the two shirt candidates, producing a $34 total.

## Phase 3 exact pricing

Call `priceCart(cart, rules, context, { maxNodes })` from
`src/engine/price-cart.ts`. The function returns the original subtotal,
total discount, final total, selected applications with their applied
savings and unit IDs, rejected applications, and a deterministic trace.
An order application lists the whole cart as its affected scope. Phase 4
adds a separate unit and line allocation breakdown. An empty cart is valid and prices
at zero. Use `optimizePromotions` directly with expanded units and
generated candidates to inspect timing and node statistics separately.

### Combination rules

- A non-stackable rule is exclusive of every other rule for the quote.
  It can still repeat on disjoint units when its application limit allows.
- Each exclusivity group permits one rule ID. Multiple applications of
  that rule can share the group, subject to overlap and application limits.
- Buy X Get Y and bundles reserve all consumed units exclusively. A
  qualifying Buy X Get Y unit is reserved even though its price is unchanged.
  Stackable fixed and percentage item offers can share a unit. Their
  nominal savings use the original price, and the combined applied savings
  stop at the unit price.
- Order offers can accompany stackable unit offers and other stackable
  order offers subject to group and rule limits. Order benefits have
  nominal savings based on the original subtotal. They apply after unit
  benefits, each capped at the remaining subtotal. An application must
  contribute at least one minor unit when reached in this sequence.
- Unit applications run before order applications. Within each scope,
  apply nominal savings descending, priority descending, then rule and
  candidate IDs ascending. This gives capped discounts a stable amount.
  Application limits are enforced per rule ID across the quote.

### Search and correctness

The optimiser gives each candidate an include branch and an exclude branch.
The include branch checks unit reservations, exclusivity groups, stackability,
and per-rule application limits against the current selection. When the
selection is complete, it also checks that other chosen applications reserved
any cheaper rewards required by a conditional Buy X Get Y candidate.

The bound adds the savings already applied to the smaller of the remaining
cart subtotal and the sum of all remaining candidates' nominal savings.
The nominal sum is itself capped at the cart subtotal to keep arithmetic
within safe integers. Each future candidate can contribute at most its
nominal savings, and none can reduce the total below zero. Ignoring
conflicts and individual unit caps can overestimate the final savings,
which is safe for pruning. The search discards a branch only when its
bound is strictly below the best known savings. A branch with the same
bound can still win on priority or stable IDs. Every subset is reached,
skipped due to an infeasible include, or pruned below the incumbent, so
a completed search proves the best final price under these rules.

Ties compare selected priority lists sorted in descending order.
The first higher priority wins. If one list is a prefix of the other,
the shorter list wins. For identical priority lists, compare the
corresponding rule ID and candidate ID pairs in ascending lexicographic
order using JavaScript string ordering. Rejections label candidates
found in another optimum as `tie_break`. Otherwise a specific conflict
can describe why a candidate cannot join the chosen selection.
`worse_total` indicates a candidate that appeared in no optimum and
had no more specific reported conflict. Generation rejections preserve
the original eligibility detail under `not_eligible`.

For `n` candidates the worst-case search visits O(2ⁿ) nodes. Each
include or undo touches the candidate's units, and complete equal-price
solutions require ordering the selected applications. Sorting and bound
setup cost O(n log n). With at most `u` units per candidate, the explicit
depth-first stack and rollback records use O(n × u) worst-case space.
The retained cart-unit and 100,000 generation-step limits apply before
search. The default search budget is 100,000 nodes, and exceeding it
throws `SearchBudgetExceededError` with diagnostics and no quote.
Many overlapping candidates or equal savings can exhaust that budget.

### Preliminary benchmark

Run `npm run build` and `node harness/benchmark-optimizer.mjs`. The harness
runs each 30-line, 500-rule scenario 30 times after five warm-ups. It reports
generation and optimisation p50 and p95 in milliseconds, nodes, pruned
branches, and budget failures. These are in-process measurements. They
provide no measurement of HTTP throughput or the 200 requests-per-second goal.


### Phase 3.1 two-unit upper bound

The overlapping-bundle benchmark generates 90 distinct two-unit candidates
for 30 units. At most 15 bundles fit, but the original bound counted all
remaining nominal savings before capping at the remaining subtotal. The
90 candidates total 72,690 nominal minor units against a 40,875-minor-unit
cart. A diagnostic replay exhausted the original node budget even when
seeded with the known optimum, so improving the initial feasible solution
alone would leave the proof bottleneck.

When every candidate is an exclusive two-unit bundle or Buy X Get Y
application, the optimiser precomputes the unit indices for each pair.
At each node it skips pairs touching a reserved unit and finds the largest
remaining pair savings incident on each free unit. The sum of these
per-unit maxima divided by two, rounded down, bounds additional savings.
Every feasible future pair contributes half its savings to each of two
distinct endpoints, and no endpoint can be used twice. Ignoring rule,
group and conditional reward restrictions in this bound can only make it
optimistic. Whole halves and odd remainders are summed separately to
keep the arithmetic safe. Pruning still requires a bound strictly below
the incumbent. The suffix bound remains available for all carts, including
ones with stackable unit or order discounts and larger bundles.

The pair estimate scans the remaining pairs and cart units per evaluated
node and adds O(n + u) working space for indexed pairs and reusable unit
arrays, where u is the number of cart units. The search remains exponential
in the worst case. Candidate generation, sorting, tie-breaking, and both
budgets are unchanged. The search retains all candidates and uses the
same feasibility checks for repeats, groups, customer limits and
conditional rewards. Independent-component decomposition would require
proving that these constraints do not couple components. The current
search keeps them together.

The before and after runs use the same fixtures and 100,000-node budget,
with 30 measurements after five warm-ups. End-to-end timings are a separate
pass calling `priceCart` directly. Times are in milliseconds. Nodes and
pruned branches were identical across runs of each fixture and version.

| Scenario | Version | Candidates | Nodes | Pruned | Generation p50 / p95 | Optimisation p50 / p95 | Pricing p50 / p95 | Budget failures (search / pricing) | Optimum proven |
|---|---|---:|---:|---:|---:|---:|---:|---:|---|
| sparse item discounts | Before | 10 | 21 | 10 | 0.645 / 1.235 | 0.045 / 0.258 | 0.663 / 0.936 | 0 / 0 | Yes |
| sparse item discounts | After | 10 | 21 | 10 | 0.590 / 0.981 | 0.046 / 0.176 | 0.708 / 1.837 | 0 / 0 | Yes |
| dense stackable item discounts | Before | 150 | 301 | 150 | 0.679 / 1.283 | 0.220 / 0.534 | 1.067 / 2.270 | 0 / 0 | Yes |
| dense stackable item discounts | After | 150 | 301 | 150 | 0.681 / 1.593 | 0.225 / 0.597 | 0.991 / 2.594 | 0 / 0 | Yes |
| overlapping bundles | Before | 90 | 100,000 | 93,736 | 0.899 / 1.633 | 9.465 / 14.204 | 9.727 / 12.787 | 30 / 30 | No |
| overlapping bundles | After | 90 | 13,461 | 10,910 | 1.056 / 2.228 | 19.703 / 23.948 | 23.976 / 45.745 | 0 / 0 | Yes |

The original overlapping-bundle timings measure time to failure. The new
search proved a 28,669-minor-unit final total in every measured run.
Timing varies with the runtime. The data measures in-process pricing,
with HTTP throughput still unmeasured.


## Phase 4 discount allocation and refunds

`priceCart` returns a `breakdown` with units in original input line
order and ascending numeric unit index. Each unit lists original price,
allocated discounts by application ID and rule ID, total discount, and
net price. Lines report their product, quantity, original subtotal,
total discount, and final subtotal. Input line order is part of the
rounding policy. The same ordered cart and pricing inputs produce the
same breakdown even when rule order changes.

### Allocation order and rounding

The allocator in `src/engine/allocation.ts` starts with each unit's
original price and uses the optimiser's **applied savings** for every
selected application. It shares the optimiser's application comparator
because the displayed applications are ordered for tie-breaking.
Unit applications run before order applications. Within each scope,
applications run by descending nominal savings, descending priority,
then ascending rule ID and candidate ID.

- Fixed and percentage offers allocate to their selected unit.
- Buy X Get Y allocates to reward units only. Qualifying units still
  appear in the application's consumed-unit footprint.
- A bundle discount is proportional to its component prices. Bundle
  units are exclusive during the unit stage, so their remaining prices
  at that point equal their original prices.
- Each order discount is proportional to all units' remaining prices
  after unit discounts and any earlier order discount. Zero-price
  units have zero weight. Customer restrictions affect which
  applications are selected, and the chosen benefit determines where
  its savings are allocated.

For each proportional application, multiply the applied discount by
each eligible unit's remaining price and divide by the sum of eligible
remaining prices. Use `BigInt` for the products and exact remainders.
Start by assigning each unit its rounded-down share. Give the leftover
minor units one at a time to the largest remainders. Equal remainders go
to later input lines first, then higher numeric unit indexes within the
line. An application that fully discounts its eligible units simply
assigns each remaining balance.

The assigned shares add up exactly to each applied discount. Each
share is capped by the unit's remaining balance. Unit and line
discounts reconcile to the quote discount, and unit and line net totals
reconcile to the optimiser's final total. A mismatch between applied
savings and allocation capacity fails explicitly. The allocation
changes neither the winning applications nor the price.

### Refund policy

`calculateRefund` in `src/engine/refund.ts` takes the original trusted
pricing breakdown, a request, and previously refunded unit IDs. Request
forms are `{ type: 'units', unitIds }` for one or more explicit units,
`{ type: 'lineQuantity', lineId, quantity }` for part of a line,
`{ type: 'line', lineId }` for the rest of a line, and
`{ type: 'order' }` for the rest of the order.

Quantity requests take the earliest unrefunded units by numeric index,
even when their net prices differ. The result lists newly refundable
unit IDs in original quote order and sums their original net prices.
Explicit requests reject already refunded units and repeated IDs.
Unknown units or lines, invalid quantities, and quantities above the
remaining count are errors. A full-order request on an originally
empty cart refunds zero. Returning a zero-priced unit still returns
its ID so the caller can record it as refunded.

For three $10 lines with a $10 order discount, the rounded-down shares
are 333 minor units each. The last line receives the spare minor unit,
so the allocations are 333, 333, and 334. The net line prices are 667,
667, and 666. Returning the last line refunds **666 minor units**.

The refund uses the original quote throughout. It does not reprice
the cart or claw back promotions. Persistent history and protection
against concurrent refunds are outside this pure function. Callers
must supply the original breakdown and complete refund history.

### Phase 4 benchmark

The original fixtures ran before and after allocation with the same 30
measured samples, five warm-ups, and 100,000-node limit. The table
shows complete `priceCart` latency in milliseconds.

| Scenario | Before p50 / p95 | After p50 / p95 | Search nodes | Budget failures before / after |
|---|---:|---:|---:|---:|
| Sparse items | 0.756 / 1.623 | 0.701 / 1.062 | 21 | 0 / 0 |
| Dense stackable items | 1.470 / 2.110 | 1.594 / 2.248 | 301 | 0 / 0 |
| Overlapping bundles | 23.351 / 26.062 | 21.072 / 41.329 | 13,461 | 0 / 0 |

Every run proved the same final price for its fixture. Dense-item
median latency rose by 0.124 ms. The bundle p95 rose by 15.267 ms while
its median fell by 2.279 ms. These sample-to-sample comparisons include
runtime variation and cannot isolate allocation cost.

## Phase 5 rule versions and quotes

### Database and startup

The Drizzle definitions live in `src/db/schema.ts`. The checked-in SQL
migration creates three tables:

- `rule_versions` stores each complete rule set in JSONB, its UUID,
  creation time, first publication time, and a SHA-256 content hash.
  The hash uses rule-ID order and sorted object keys. Identical content
  can have distinct version IDs. A database trigger protects historical
  content and timestamps and prevents deleting a historical version.
- `active_version` stores one pointer to the active version and the time
  the pointer was last changed. It starts with no active version.
- `quotes` stores the version foreign key, original cart, pricing context,
  algorithm version, complete result, and creation time. It indexes the
  version foreign key and rejects updates to saved quotes.

The server runs checked-in Drizzle migrations before listening, both
with `npm start` and with Compose. The database role must have permission
to run the migrations. A PostgreSQL advisory lock serialises startup
migration attempts. Drizzle's journal records completed migrations so
restarts reuse the existing schema and data. The server then recovers the
active snapshot from the database. Build the image with `docker compose
up --build --wait`; the image includes the migration directory.

### API

| Method and path | Success response |
|---|---|
| `POST /rules/versions` | 201, new immutable version metadata and rules |
| `POST /rules/versions/:id/publish` | 200, activated version and pointer update time |
| `GET /rules/versions/:id` | 200, historical version |
| `GET /rules/active` | 200, active version |
| `POST /quotes` | 201, saved quote with ID, version, pricing inputs and complete result |
| `GET /quotes/:id` | 200, saved quote |
| `GET /quotes/:id/replay` | 200, recalculated result and a `matches` flag |

Create a complete rule version, then publish the returned version ID.

```sh
curl -X POST http://localhost:3000/rules/versions \
  -H 'content-type: application/json' \
  -d '{"rules":[{"id":"shirt-10","type":"percentage","basisPoints":1000,"selector":{"kind":"product","productId":"shirt"},"priority":0,"stackable":true}]}'
curl -X POST http://localhost:3000/rules/versions/VERSION_ID/publish
curl http://localhost:3000/rules/active
curl -X POST http://localhost:3000/quotes \
  -H 'content-type: application/json' \
  -d '{"cart":{"lines":[{"id":"line-1","productId":"shirt","category":"clothing","quantity":2,"unitPriceMinor":2000}]}}'
curl http://localhost:3000/quotes/QUOTE_ID/replay
```

Errors have an `error` object with `code` and `message`. Malformed requests
and invalid rule or cart input return 400. Unknown UUIDs return 404,
absence of an active version and unsupported algorithm versions return
409, and generation or optimisation budget exhaustion returns 422.
Database failures return 500 without exposing query details in the
response. The quote route returns 201 only after the insert succeeds.

### Publishing, snapshots, and replay

Creating a version validates the complete rule set. Publishing compiles
it before a transaction locks the singleton row and updates the pointer.
The process serialises publication requests in the order they enter the
service and swaps its frozen in-memory snapshot after each successful
commit. A repeat publication of the active version is idempotent.
A concurrent quote already holding the old snapshot can finish with it.
Quotes starting after publication succeeds use the new snapshot. Failed
publication leaves the preceding active snapshot intact.

The snapshot indexes item selectors by product or category. A Buy X Get Y
rule is indexed by its buy selector and a bundle by a required component.
Order rules are always passed through. The engine handles remaining
requirements and customer eligibility. Indexed-out rules retain their
original rejection reasons and budget accounting, so explanations match
unindexed pricing. Building the complete rejection trace still visits
the skipped rule IDs.

The server supplies the pricing timestamp. Phase 6 supplies trusted
customer history for requests with a registered `customerId`. Customer
history in the request is rejected. Historical Phase 5 integration tests
still use an explicit server-side fixture. Quotes and replays never
consume customer promotions.

Replay reads the original quote and historical rule version, then runs
the pricing engine with the stored cart, timestamp, and customer context.
It compares the entire deterministic result, including totals, selected
and rejected applications, explanations and allocations. Runtime
diagnostics are separate. A mismatch returns `matches: false` and the
recalculated result. The current implementation supports algorithm
version `1`; future incompatible versions require retaining the old
implementation for replay.

The cache guarantee applies to one serving process. Other processes do
not automatically adopt a local publication. Coordinated multi-replica
activation remains later work. The Phase 5 routes have no application
authentication and are intended for a trusted assessment environment.

### Real PostgreSQL tests and preliminary performance

Run the suite against a PostgreSQL role that can create databases. The
integration suite creates and drops its own database.

```sh
docker compose up -d --wait db
TEST_DATABASE_URL=postgresql://pricing:pricing@127.0.0.1:5432/postgres npm test
npm run typecheck
npm run build
TEST_DATABASE_URL=postgresql://pricing:pricing@127.0.0.1:5432/postgres node harness/benchmark-pricing-api.mjs
node harness/benchmark-optimizer.mjs
```

Without `TEST_DATABASE_URL`, Vitest skips the PostgreSQL suite. The HTTP
benchmark also uses a disposable database. It measures serial loopback
requests through request validation, snapshot retrieval, pricing,
allocation, quote persistence, and response serialization. This is
preliminary latency measurement, separate from the later throughput test.

Measured on this workspace with PostgreSQL 17, 30 cart lines, and 500
active rules (60 matching). The serial loopback HTTP run returned and
persisted all 100 measured quotes plus 10 warm-ups. Full response latency
was **15.109 ms p50** and **25.433 ms p95**.

| Unchanged in-process fixture | Pricing p50 / p95 (ms) | Nodes | Budget failures |
|---|---:|---:|---:|
| Sparse items | 0.767 / 2.733 | 21 | 0 / 30 |
| Dense stackable items | 1.879 / 2.405 | 301 | 0 / 30 |
| Overlapping bundles | 21.384 / 26.656 | 13,461 | 0 / 30 |

## Phase 6 customer eligibility and purchase confirmation

### Customer history and the quote lifecycle

Create a customer with `POST /customers` and an empty JSON object, and
retrieve it with `GET /customers/:id`. A `POST /quotes` request with a
registered `customerId` reads that customer's history in a read-only,
repeatable-read transaction. PostgreSQL supplies completed visits from
the pricing timestamp's UTC month and the latest redemption at or before
that timestamp for each relevant cooldown rule. The engine still applies
the existing Nth-visit policy and exact 30-day cooldown. Rule IDs identify
the same promotion across published versions.

Unknown customer IDs return 404. Anonymous quotes can use unrestricted
offers and require an identified customer's new quote before confirmation.
The client supplies no visit counts, redemption history, or eligibility
flags. A quote stores the server-selected timestamp and database history.
Only a confirmed purchase creates a visit and records redemptions.
Historical replay uses the saved context even after history changes.

### Database and transaction boundaries

The startup migration adds `customers`, `orders`, `customer_visits`,
`redemptions`, and `confirmation_keys`. The customer row supplies
one stable lock target. Orders have a unique original quote FK.
Visits have a unique order FK, and redemptions are unique by order and
stable rule ID. History indexes support the eligibility queries. Orders,
visits, redemptions and confirmation records are immutable. The
migration works after Phase 5 and on a fresh database.

Confirmation starts a PostgreSQL transaction, checks the idempotency
record, and serialises contenders for the same key with a transaction
advisory lock. It rechecks the key before locking the customer row with
`SELECT ... FOR UPDATE`. Every new confirmation acquires locks in that
order. Under the customer lock, it reads the latest committed history
and runs the original quote's rule version through the pricing engine.
Confirmation timestamps advance by a millisecond when necessary so a
visit already committed in the same millisecond still counts. The lock
is shared by every app instance using this database. The transaction
does not make external network calls.

If the total, selected applications or allocation has changed, the API
commits a replacement quote and returns **409** with
`reconfirmation_required`. Review that quote and confirm it using a new
key. A successful confirmation atomically commits the order, one visit,
any restricted redemptions, and the idempotency record before returning
**201**. The order stores the confirmed pricing result.

### Expiry, retries, and errors

A quote expires 15 minutes after its stored pricing timestamp. A quote
that has expired returns `quote_expired`; obtain a fresh quote using the
active rules. Until expiry, confirmation uses the original version even
if another version was published. A reconfirmation quote uses the same
historical version and has its own 15-minute lifetime. Historical replay
is independent of expiry.

An idempotency key is global and binds the original quote ID and optional
branch ID. Repeated requests return the same committed result, including
a persisted replacement quote if reconfirmation was required. Using the
key with different input returns `idempotency_conflict`. A different
key cannot create another order for an already confirmed quote.
Abandoned quotes reserve no eligibility. Other errors do not reserve a
key or leave partial purchases, and budget exhaustion returns 422.
There are no payment calls or payment side effects.

```sh
curl -X POST http://localhost:3000/customers -H 'content-type: application/json' -d '{}'
curl http://localhost:3000/customers/CUSTOMER_ID
curl -X POST http://localhost:3000/quotes \
  -H 'content-type: application/json' \
  -d '{"customerId":"CUSTOMER_ID","cart":{"lines":[{"id":"line-1","productId":"shirt","category":"clothing","quantity":1,"unitPriceMinor":1000}]}}'
curl -X POST http://localhost:3000/quotes/QUOTE_ID/redeem \
  -H 'content-type: application/json' -H 'idempotency-key: purchase-123' \
  -d '{"branchId":"north"}'
curl http://localhost:3000/orders/ORDER_ID
```

These endpoints assume a trusted assessment environment. Authentication
and authorization are outside this phase. The concurrency tests cover
independent processes' database locking protocol using two independent
Fastify app instances and pools in one test environment. Coordinated
rule publishing, Docker replicas, load balancing, and a throughput test
remain later work. Hot customers deliberately serialise and can queue
pool connections under bursts.

### Verification and preliminary timings

With `TEST_DATABASE_URL` set, run `npm test -- --reporter=default
--silent=false` to see purchase timing observations. The integration
suite creates a disposable database. In each of three rounds it
submitted 200 distinct, eligible quotes for one customer through two
Fastify instances and two PostgreSQL pools. Each round produced one
purchase at 800 minor units and 199 persisted reconfirmation quotes at
1,000 minor units. PostgreSQL contained exactly one corresponding order,
visit and restricted redemption per round. A retry through the other
instance returned the winning order.

| Round | Confirmation p50 / p95 (ms) | Customer-lock query p50 / p95 (ms) | Peak pool queue |
|---|---:|---:|---:|
| 1 | 1196.806 / 2112.084 | 185.062 / 268.092 | 180 |
| 2 | 909.125 / 1615.457 | 147.439 / 189.532 | 180 |
| 3 | 917.691 / 1619.949 | 149.831 / 194.302 | 180 |

The lock-query timing includes the database round trip and time waiting
for the row lock. End-to-end timing includes pool checkout. The queues
cleared without observed acquisition timeouts, deadlocks or unexpected
transaction failures during the 600-attempt test.

Over 60 serial requests after five warm-ups, Fastify injection measured
authoritative quote latency at **5.536 / 10.007 ms p50 / p95** and
confirmation latency at **11.044 / 19.987 ms**. The unchanged Phase 5
loopback HTTP quote fixture measured **16.173 / 44.312 ms** over 100
samples. That fixture uses anonymous quotes.

| Unchanged in-process fixture | Pricing p50 / p95 (ms) | Budget failures |
|---|---:|---:|
| Sparse items | 0.739 / 1.687 | 0 / 30 |
| Dense stackable items | 1.857 / 6.722 | 0 / 30 |
| Overlapping bundles | 22.202 / 44.214 | 0 / 30 |

These are preliminary latency measurements. They do not establish HTTP
throughput or validate a Docker-based two-replica deployment.
