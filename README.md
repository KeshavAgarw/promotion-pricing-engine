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

Phase 5 originally used a single-process active cache. Phase 7
supersedes that policy with an authoritative pointer lookup on both
replicas. The assessment routes have no application authentication.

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
rule publishing and Docker replica verification are described in Phase 7.
Hot customers deliberately serialise and can queue pool connections
under bursts.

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

## Phase 7 deployment and coordinated publication

```sh
cp .env.example .env
docker compose up --build --wait
curl -i http://localhost:3000/health
docker compose down
```

Nginx is the only published application endpoint. It uses round-robin
routing to `backend1` and `backend2`, which share the same image and
PostgreSQL database. Both take the same session advisory lock while
checking and applying migrations before listening. The Compose health
checks gate initial startup. Graceful shutdown closes Fastify and its
database pool. The PostgreSQL volume survives `docker compose down`;
the database port is bound to loopback for diagnostics and tests.

Responses carry `X-Instance-Id`. Quote and confirmation diagnostics
include the active lookup or customer-lock query in `Server-Timing`
and pool gauges in `X-Pool-Active`, `X-Pool-Waiting` and
`X-Pool-Limit`. The gauges sample pool occupancy at response time.
Direct diagnostics use `docker compose exec -T backend1` or
`backend2` and loopback inside that container, without a public port.

Nginx re-resolves backend names with Docker DNS and uses passive
failure detection. It can select the other backend on a connection
failure. Nginx's default non-idempotent protection prevents forwarding
a POST to a second backend once it has been sent upstream. If the
client loses a purchase response, retry at the API using the same key.
A request already sent or a request during DNS convergence can fail.
The liveness endpoint alone does not check database availability.

### Publication consistency

The chosen design uses an authoritative active-version lookup for each
quote, plus immutable compiled caches keyed by rule version. This
adds one small PostgreSQL read per request. A warm replica avoids
reading and compiling the complete rule set. Cold requests for the
same version share one concurrent cache fill on that replica. The
database is required at admission, and a pointer read failure returns
an error even if an older snapshot is cached.

A coordinated preparation and activation barrier could remove the
lookup but requires defining live membership, fencing stale peers,
and recovering partial preparation after a crash. Asynchronous
notifications alone leave a window when one replica can still serve
an old version. This deployment uses neither mechanism.

Publication validates and compiles the immutable version first.
Concurrent publishers lock the singleton pointer row in PostgreSQL.
The transaction commit is the **linearization point**. A quote
captures the pointer observed by its PostgreSQL read, and remains on
that version until its response is stored. Quotes whose pointer reads
begin after a successful publication response see that version or a
later committed version. This also applies if another version is
published before a cold cache fill completes.

Publication proceeds with either replica unavailable. If a publisher
dies before commit, the transaction rolls back. If it dies after
commit, the surviving replica sees the new pointer. Clients can check
`GET /rules/active` after a lost publication response. Restarted
replicas read and compile the authoritative active version before
accepting traffic. No notification has to be replayed.

### Reproducing verification

Use an assessment database. The Compose harness creates test records
and restarts or kills services on purpose. The k6 harness publishes a
load fixture and persists quotes.

```sh
TEST_DATABASE_URL=postgresql://pricing:pricing@127.0.0.1:5432/postgres npm test
npm run typecheck
npm run build
docker compose config --quiet
node --env-file-if-exists=.env harness/compose-replicas.mjs
k6 run --quiet harness/phase7-load.js
node harness/benchmark-optimizer.mjs
```

Set `BASE_URL` and `DATABASE_URL` for a nondefault deployment.
The Compose harness uses PostgreSQL locks and observed waits to
synchronise in-flight quotes and interrupted publications. A test
relay discards responses after verifying the corresponding commit.
The harness checks prices, promotions, and traces against simple
independent expectations and reconciles purchases in PostgreSQL.

The k6 harness offers 25, 50, 100 and 200 requests per second in
eight-second steps with gaps. It uses 30 lines, 500 active rules,
and a mix of fixed, percentage, order, bundle and Buy X Get Y offers.
Only responses with the expected version and price count as successes.
Dropped iterations are requests the load generator could not start.
Latency percentiles cover successful requests. These are preliminary
same-host measurements, and the original difficult overlapping-bundle
benchmark remains part of the in-process suite.

### Phase 7 observed results

The Compose harness observed 105 quotes during publication and 48
explicitly submitted after successful publication. Both replicas
handled quotes. The held quote returned the earlier version with its
original price, while all explicitly post-publication quotes used the
new version. All 200 historical replays matched. The harness verified
rollback before activation, survival of a committed publication with a
lost response, one-replica failover and restart, and recovery of quotes,
rules, orders and redemptions after restarting both replicas and
PostgreSQL. The survivor probe observed no transient HTTP errors in
this run.

| One-line diagnostic (ms) | Quote p50 / p95 | Active lookup p50 / p95 |
|---|---:|---:|
| Nginx | 7.026 / 24.146 | 1.197 / 3.076 |
| Direct backend1 | 7.422 / 13.731 | 1.018 / 1.877 |
| Direct backend2 | 6.103 / 14.306 | 0.939 / 2.553 |
| Nginx during publication | 17.492 / 51.268 | 2.206 / 8.038 |

Four measured publications had p50 **22.437 ms** and p95
**33.775 ms**.

Each of the three 200-request redemption rounds reached each replica
100 times and produced one order at 800 minor units and 199
reconfirmation quotes at 1,000 minor units. SQL verified one matching
visit and restricted redemption and 199 replacement records per round.
The opposite replica returned the original order on retry. There were
no unexpected HTTP results. The largest response-time pool sample was
10 active and 89 waiting on a replica.

| Redemption round | Confirmation p50 / p95 (ms) | Customer-lock query p50 / p95 (ms) |
|---|---:|---:|
| 1 | 1742.203 / 2497.324 | 180.995 / 358.815 |
| 2 | 1076.002 / 1896.894 | 144.266 / 293.020 |
| 3 | 1006.147 / 1628.565 | 134.644 / 248.248 |

| Offered rps | Achieved successful rps | Successful | Dropped | Backend1 / backend2 | Successful latency p50 / p95 / p99 (ms) |
|---:|---:|---:|---:|---:|---:|
| 25 | 25.125 | 201 | 0 | 101 / 100 | 20.311 / 194.582 / 230.786 |
| 50 | 50.000 | 400 | 0 | 199 / 201 | 17.384 / 174.518 / 221.099 |
| 100 | 88.000 | 704 | 97 | 353 / 351 | 797.724 / 1717.247 / 2312.087 |
| 200 | 116.625 | 933 | 668 | 467 / 466 | 1466.240 / 4048.211 / 4607.991 |

The attempted requests had zero HTTP or price-validation errors and
zero search-budget failures. Achieved rate divides completed successes
by the offered window and includes requests that finish during the
grace period. At 200 offered rps, the per-replica pool samples reached
10 active and 96 waiting. Active pointer lookup p95 rose to 944.815 ms
including pool checkout and database latency. The load generator and
deployment shared a Cloud workspace with a two-CPU quota. Docker
reported shared-looking CPU and memory samples across services, so
these measurements cannot attribute resource use to individual
containers. The 200-rps throughput target remains unverified.

All unchanged in-process fixtures still proved optimality with zero
budget failures. Complete pricing p50/p95 in milliseconds follows.

- Sparse item discounts ran at 0.784 / 1.945 ms.
- Dense stackable item discounts ran at 1.777 / 2.434 ms.
- Overlapping bundles ran at 20.096 / 64.335 ms.

## Phase 8A profiling and quote throughput

### Method

The same k6 fixture uses 30 cart lines, 500 active rules, the Nginx
endpoint, and both backend replicas. Its constant-arrival-rate
executor opens requests independently of earlier completions.
The harness records validated successes, attempted failures,
search-budget failures, and iterations k6 could not start.
Success rate divides validated successes by the measurement window.
The 12-second comparison stages use a five-second warm-up. A separate
200-rps run uses a 12-second warm-up and a 60-second measured window.
VUs may grow to twice the offered rate, with a minimum maximum of 50.
Actual timings vary between short stages and the sustained window.

Set `QUOTE_PROFILE_EVERY=8` to sample every eighth quote on each
replica. Sampled responses include `X-Quote-Profile` with millisecond
spans. The pool span sums the checkouts made by the request. The active
lookup and insert spans include their own pool checkout time, so these
percentiles overlap. The insertion span also includes driver work and
database commit acknowledgement. Event-loop p95 is a rolling process
sample, and response serialization excludes transmission. The regular
response and historical trace omit profiling data.

The workspace had a quota of two CPU cores and an 8-GiB memory limit.
The shared PostgreSQL 17 instance used 128 MiB of shared buffers,
100 maximum connections, synchronous commit and fsync enabled, and a
pool maximum of ten per backend. `pg_stat_statements` was unavailable.
The sampler used `pg_stat_activity`, database-counter deltas, and the
shared cgroup's CPU and memory readings. The load generator and
deployment shared the workspace. A separate loopback control sent the
same large JSON response from a static server with the pricing workload
idle. It serves solely as a generator and transfer control.

### Reproduction

```sh
QUOTE_PROFILE_EVERY=8 docker compose up --build --wait
WARMUP_SECONDS=5 STAGE_SECONDS=12 k6 run --quiet harness/phase7-load.js
RATES=200 WARMUP_SECONDS=12 STAGE_SECONDS=60 k6 run --quiet harness/phase7-load.js
RATES=25 CUSTOMER_HISTORY=1 k6 run --quiet harness/phase7-load.js
node harness/profile-postgres.mjs 75
node harness/generator-control.mjs
```

Run the PostgreSQL sampler alongside the load test, using the same
`DATABASE_URL`. The control needs a previously stored 30-line quote
and a `k6` binary on PATH or at `K6_BIN`. Reproduce the deployment
and redemption checks with the Phase 7 Compose harness.

### Baseline and bottleneck

| Sampled stage, milliseconds p95 | 25 offered rps | 200 offered rps |
|---|---:|---:|
| HTTP input parsing and schema validation | 1.330 | 1.436 |
| Cart validation and copying | 0.352 | 0.199 |
| Pool acquisition, summed | 0.353 | 2,535.217 |
| Active pointer lookup | 3.280 | 1,456.748 |
| Compiled snapshot retrieval | 0.006 | 0.008 |
| Rule index and rejection preparation | 0.184 | 0.192 |
| Candidate generation | 0.577 | 2.909 |
| Exact optimisation | 0.766 | 1.815 |
| Discount allocation | 0.255 | 0.819 |
| Quote JSON encoding | 0.958 | 11.451 |
| Quote insert, including pool checkout | 21.459 | 1,689.803 |
| HTTP response serialization | 1.433 | 8.645 |
| Event-loop delay, rolling p95 | 14.189 | 203.306 |

The anonymous baseline has no customer-history query. A separate
25-rps identified-customer run measured **9.645 ms p95** for customer
history. The baseline produced 37 timing samples at 25 rps and 150 at
200 rps. The two quote database calls queue under load, and the
pricing algorithm occupies a much smaller measured slice. PostgreSQL
samples during the narrowed-return experiment included insert
execution, WAL sync and WAL write waits, with no sampled deadlocks
or database-counter rollbacks. That 38-second sample window averaged
1.16 CPU cores across warm-up, low, and high stages and peaked at
about 3.1 GiB in the shared cgroup. It does not isolate the CPU cost
of PostgreSQL and JavaScript.

The standalone generator control delivered 2,393 successful responses
in 12 seconds with zero dropped iterations. Its 127,459-byte response
had a 9.289 ms p95. This confirms that the generator can issue roughly
200 requests per second with large responses when quote computation
and persistence are absent.

### Focused experiments

The production quote insert now returns only its database-generated
timestamp. The application already has the UUID, version, cart, context
and exact result it inserted, so re-reading and decoding the JSONB
columns was redundant. The insert still completes before a successful
response. This applies to ordinary and replacement quotes. The
version lookup, optimiser, allocation, replay and purchase transaction
semantics are unchanged. A PostgreSQL regression test compares the
entire returned quote with the stored quote and its replay.

| Comparable 200-rps stage | Successful rps | Success latency p50 / p95 / p99 (ms) | Dropped | Attempt failures / budget failures |
|---|---:|---:|---:|---:|
| Profiled baseline | 99.667 | 2289.021 / 6688.986 / 7994.777 | 1064 | 0 / 0 |
| Narrow insert return | 127.917 | 1576.998 / 4493.092 / 5606.890 | 869 | 0 / 0 |
| Narrow return plus reuse of encoded response JSON | 101.917 | 2627.469 / 4908.722 / 7911.790 | 1058 | 0 / 0 |
| Narrow return plus PostgreSQL LZ4 | 138.250 | 926.022 / 4603.850 / 5945.592 | 732 | 0 / 0 |

Reusing the encoded response reduced measured response serialization
p95 from 6.790 to 0.328 ms under load. It did not improve end-to-end
results in the comparison, so the special response serializer was
removed.


PostgreSQL insert observations included WAL and write waits with the
default PGLZ compression. The LZ4 experiment reduced sampled insert p95
from 2,009.955 to 1,379.412 ms and raised successful throughput, while
overall p95 was slightly higher than the narrow-return-only sample.
The migration selects LZ4 for newly written large quote results where
PostgreSQL supports it. Existing rows are left untouched. Unsupported
builds retain their existing compression. Quote data and synchronous
commit semantics are unchanged.

For Cloud verification, compiled application files and the migration
directory were mounted read-only into the existing Node runtime image.
Both Compose replicas served the same compiled code and applied the
migration under the existing startup lock.


### Final load tests

All rates use the same fixture. Latencies are in milliseconds for
validated successful quotes.

| Offered rps | Successful rps | Successful | Dropped | Backend1 / backend2 | p50 / p95 / p99 | Failures / budget failures |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 25 | 25.000 | 300 | 0 | 149 / 151 | 13.614 / 57.831 / 139.212 | 0 / 0 |
| 50 | 50.083 | 601 | 0 | 300 / 301 | 11.527 / 36.455 / 73.255 | 0 / 0 |
| 100 | 100.083 | 1,201 | 0 | 600 / 601 | 12.563 / 71.373 / 106.194 | 0 / 0 |
| 200 | 144.667 | 1,736 | 665 | 867 / 869 | 1281.350 / 2628.945 / 2884.835 | 0 / 0 |
| 200, sustained 60 s | 136.583 | 8,195 | 3,798 | 4,094 / 4,101 | 1699.236 / 5621.819 / 5834.703 | 0 / 0 |

In the sustained window, checkout p95 was **5,329.461 ms** across
a request's checkouts, active lookup p95 **2,863.334 ms**, insert p95
**2,905.917 ms**, and rolling event-loop p95 **163.054 ms**.
The sampled p95s overlap. Candidate generation, exact optimisation,
and allocation remained at or below **1.533 ms p95 each**.
Per-replica pool samples reached 10 active connections and 383
queued waiters. An identified-customer high-load pass measured
**922.012 ms p95** for history retrieval, which includes its
pool checkout and read-only database transaction.

The sustained sampler averaged **1.946 CPU cores** against the
two-core quota and peaked at about **3.75 GiB** of shared cgroup
memory. It observed 44 insert samples waiting on WAL sync, 134
on WAL writes, and 175 executing. Database-counter rollbacks and
deadlocks were zero in that sample window. Both `synchronous_commit`
and `fsync` remained enabled.

The sustained throughput and p95 targets were both missed. The
generator reached its 400-VU cap while requests queued. The next
measurement should put k6 on another host and repeat the same
durable database workload with per-process CPU and PostgreSQL
statement and WAL statistics. That would separate generator and
application CPU contention from database write cost before changing
pool capacity or trying another persistence design.


### Regression checks

All 109 tests passed with real PostgreSQL, including exhaustive
optimiser comparisons, allocation and refund invariants, the new
profiled persisted-response check, and historical replay. The Compose
harness replayed 200 quotes, verified publication and recovery across
replicas, and again reconciled one redemption and 199 replacement
quotes in each of three 200-attempt rounds. Both replicas and
PostgreSQL restarted without losing the verified records.

The unchanged in-process fixtures all proved optimality with zero
budget failures. The overlapping-bundle fixture used 13,461 nodes
and measured 21.454 /
64.360 ms p50 / p95. The existing
serial loopback HTTP fixture measured 11.236 /
30.130 ms p50 / p95 and persisted all measured
and warm-up quotes.

## Phase 8B assessment verification

The 40 self-authored golden cases in `harness/assessment/golden-cases.ts`
are a separate test pack from any official assessment material. Each
case stores an ordered cart, rule set, fixed pricing timestamp, optional
customer history, and independently reasoned expected totals and applied
savings. Relevant cases include expected rejections, allocations or
refunds. The runner reports each case, mismatch details, and aggregate
results in JSON. The eight adversarial cases use five types of conflict,
including unit reservations, global stackability, exclusivity, customer
limits and caps. The greedy baseline takes the largest nominal saving
first, breaks ties by stable rule and candidate ID, and never revisits a
rejected candidate.

The independent checker does not call production optimisation or
allocation. It reconciles units, lines, applied amounts, refunds and
trace entries against the original inputs. For small cases the independent
enumerator builds possible applications from cart subsets and the
exhaustive solver prices all subsets to verify optimality and tie-breaking.
That reference is limited to ten units and twenty candidates. Financial
reconciliation and selected-promotion checks alone do not establish
global optimality for larger carts. Historical and purchase checks need
the original records. The Compose harness reads persisted quotes, rules,
orders, visits and redemptions from PostgreSQL and uses synchronized
publication checks. It covers the records created by the harness.
Negative tests corrupt only in-memory evidence.

### Commands

```sh
npm run --silent assessment:golden > golden.json
npm run --silent assessment:quick > assessment-quick.json

# Use a disposable assessment database. The harness restarts replicas
# and PostgreSQL and creates persistent test records.
docker compose up --build --wait
TEST_DATABASE_URL=postgresql://pricing:pricing@127.0.0.1:5432/postgres \
  npm run --silent assessment:full > assessment-full.json

npm run --silent assessment:generate -- random --seed 7265 --index 10 --count 1
npm run --silent assessment:check -- evidence.json
```

Quick mode marks PostgreSQL and Docker checks skipped. Full mode fails
if required infrastructure or evidence is missing. Set `DATABASE_URL`
and `BASE_URL` if the Compose deployment uses nondefault addresses.
`assessment:check` takes a JSON evidence file or stdin. Pricing evidence
uses `kind: "pricing"`, `inputs`, and `result`, with optional `exact`,
`repeated`, `reordered`, and refund evidence. Historical evidence has
`kind: "historical"` and `args` in the order quote, version, replay,
optional admitted version. Purchase evidence has `kind: "purchase"` and
`records` containing orders, quotes, versions, visits and redemptions.

The generator modes are `golden`, `random`, `historical`, `concurrent`,
`load`, and `load-random`. Record the seed and index from a random
failure and reuse them with `--count 1`. Generated datasets accept
`--seed`, `--index` and `--count` where applicable. Random and historical
datasets also accept `--lines` and `--rules`. The `load` mode exports the
unchanged 30-line, 500-rule k6 fixture. `load-random` produces a separate
configurable scenario without filtering it by difficulty. Sustained
performance verification remains Phase 8C.

### Golden case index

| ID | Scenario |
|---|---|
| G01 | No offers |
| G02 | Unmatched product |
| G03 | Percentage by product |
| G04 | Percentage by category |
| G05 | Fixed amount per unit |
| G06 | Fixed discount capped at price |
| G07 | Percentage rounds down per unit |
| G08 | Free unit has zero percentage savings |
| G09 | Cheapest eligible reward |
| G10 | Repeated Buy X Get Y |
| G11 | Missing Buy X qualifier |
| G12 | Bundle reaches fixed package price |
| G13 | Bundle cannot fill both slots from one unit |
| G14 | Order threshold equality |
| G15 | Order threshold missed by one |
| G16 | Order percentage |
| G17 | Nth visit qualifies in UTC month |
| G18 | Nth visit rejects too-early customer |
| G19 | Nth visit rejects too-late customer |
| G20 | Anonymous shopper cannot receive restricted benefit |
| G21 | Cooldown still active one millisecond early |
| G22 | Cooldown ends at exactly thirty days |
| G23 | Cooldown is specific to stable rule identity |
| G24 | 10 percent and 15 percent share an exclusivity group |
| G25 | Priority breaks a price tie |
| G26 | Stable rule ID breaks equal-priority tie |
| G27 | Stackable discounts on the same unit |
| G28 | Order allocation and 666-minor-unit partial refund |
| G29 | Order allocation follows item discounts |
| G30 | Quantity refund selects earliest unrefunded unit |
| G31 | Free reward refunds zero |
| G32 | Order ignores zero-priced unit weights |
| G33 | Two $20 shirts and a $10 cap |
| G34 | One pair blocks two compatible bundles |
| G35 | Non-stackable order offer versus disjoint unit savings |
| G36 | Exclusivity allows repeats of the winning rule |
| G37 | Cooldown slot belongs on the smaller eligible unit |
| G38 | Clipped stack wastes an exclusivity group |
| G39 | Reserve cheap reward to unlock dear reward |
| G40 | Repeated non-stackable item rule beats one stackable application |

The Phase 8B full verification passed all 40 golden cases and eight
greedy counterexamples, with 163 automated tests and zero skips. The
checker rejected all 12 corruption tests and matched the independent
reference on 250 seeded end-to-end cases. Compose verified 200 exact
historical replays, 48 post-publication quotes and three 200-attempt
redemption rounds. Every round recorded one purchase and 199
reconfirmation quotes. Replica and PostgreSQL restart recovery passed.

## Phase 8C final assessment evidence

See the [compliance matrix and verification report](docs/assessment-verification.md)
and the [machine-readable report](docs/assessment-verification.json).
Pricing computes in memory against a compiled snapshot. A complete
quote request still depends on PostgreSQL for the authoritative version
lookup, customer history when a customer is supplied, and durable quote
persistence before success. The lookup avoids a stale version on either
replica after publication and adds a database operation to every quote.

### Rerun the sustained test from a separate load generator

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

## Phase 9 — Historical rule simulation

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
counts and the existing performance limitations.
