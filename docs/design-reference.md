# Design reference notes

Use these notes when drafting a short design document for the assessment.
They describe the existing implementation and its verification boundaries.

## Scope and assumptions

- A cart carries stable line IDs, unit prices in integer minor units and
  quantities. Expansion gives each unit a deterministic identity.
  Selectors use exact product IDs or categories. Percentages use basis
  points and round down. Spend thresholds use the original subtotal.
- Bundles and Buy X Get Y reserve their participating units. Cheapest
  free rewards are evaluated in the context of units reserved by other
  selected promotions. Stackability and exclusivity constrain the
  entire selection. Customer-restricted offers have a per-quote limit.
- The pricing timestamp is supplied to the engine. Visit counters use
  UTC months and cooldown eligibility uses actual redemption timestamps.

## Components and data

```text
                     ┌─ Fastify replica 1 ─┐
Client ── Nginx ─────┤                     ├── PostgreSQL
                     └─ Fastify replica 2 ─┘
                        Each replica runs
                        rule snapshot → exact search → allocation
```

The engine computes entirely in memory. A complete quote request reads
the authoritative rule pointer from PostgreSQL, reads customer history
when applicable and persists the quote before replying. Immutable
compiled rule snapshots are cached per replica and indexed by
product/category to avoid generating irrelevant candidates.

| Entity | Relationship |
|---|---|
| `rule_versions`, `active_version` | The singleton active pointer references an immutable ruleset. Publication metadata can record its first activation. |
| `quotes` | References its rule version and stores the cart, pricing context, exact result and algorithm version. |
| `customers`, `orders` | A completed order joins a customer to a unique quote and its rule version. It stores final terms and confirmation time. |
| `customer_visits`, `redemptions` | A visit is unique per order. A redemption is unique per order and rule and references the confirmed order, quote, customer and version. |
| `confirmation_keys` | A key records one order or replacement quote for the original quote and branch request. |

## Exact search and money

Greedy selection can pick a free $10 cap that reserves two shirts.
Two 40% discounts on the $20 shirts instead save $16. Candidate
generation preserves alternative overlaps and conditional cheapest
rewards. Branch-and-bound explores feasible selections with deterministic
ordering. A feasible incumbent and optimistic remaining-savings bounds
prune branches that cannot improve the result. An additional bound for
suitable two-unit promotions assigns half the nominal savings to each
endpoint and uses the maximum per endpoint. Its applicability excludes
cases where that bound would undercount combinations.

Equal-price solutions compare the ordered priority sequence, then favor
fewer applications, then use stable rule and candidate IDs. A branch
that can tie remains eligible for that comparison. Candidate generation
and search limits fail explicitly before an unproven result is returned.

Unit-phase discounts apply before order-level discounts and are capped
by the remaining eligible price. Order or multi-unit amounts are
allocated proportionally to eligible residual amounts. Integer
quotients and ordered remainders allocate the final cents
deterministically. The result reconciles unit and line net amounts to
the final total. Refund calculations sum the original paid amounts of
unrefunded units.

## Publication, replay and confirmation

- Publishing compiles and validates the immutable version, then takes
  the PostgreSQL singleton row lock and commits the pointer change.
  Each quote reads that pointer at admission. A quote that already
  captured the old version can finish with it. Quotes admitted after
  the commit read the new version. A per-replica cache only stores
  immutable content by version ID.
- Replay reads the saved cart, context and immutable version. It
  recomputes the full result and compares it with the original.
  Unsupported historical algorithm versions fail explicitly.
- Confirmation takes a transaction-scoped advisory lock for the
  idempotency key and a row lock for the customer. It reprices with
  the original version, using trusted history read under the customer
  lock. A changed result returns and persists a replacement quote
  for explicit reconfirmation. A successful transaction commits the
  order, visit, restricted redemptions and idempotency record together.
  Uniqueness constraints guard against duplicate orders and redemptions.
  A retry restores the recorded result. Reusing a key for a different
  quote or branch conflicts.
- Invalid input, missing IDs, expired quotes, pricing budgets and
  database errors have explicit response paths. PostgreSQL is a
  dependency for authoritative service operations. Health is a
  liveness endpoint.

## Simulation, performance and trade-offs

Simulation orders the sample by confirmation time and ID, uses the
linked immutable cart and reconstructs eligibility strictly before the
confirmed timestamp from the actual ledger. It runs the proposed draft
inside a read-only historical snapshot. Only successful comparisons
enter both aggregates. Missing or mismatched historical records can
be skipped. It depends on a complete ledger and holds actual behavior
fixed, including prior redemptions. It caps each request at 40 orders
and applies both time and pricing budgets.

The sustained run reached 136.583 successful requests/s at 200 offered
and 5,621.819 ms p95. The application and load generator shared a
two-core Cloud environment. Sampled pool acquisition reached
5,329.461 ms p95 and PostgreSQL repeatedly waited on WAL writes and
syncs. Candidate generation, optimisation and allocation were each
at or below 1.533 ms p95. Quote insertion now returns only the
database-generated timestamp, optional LZ4 compression was added
where supported, and shared response encoding was tried and reverted.
Durable commit settings stayed enabled. Separate-host testing with
per-process and PostgreSQL instrumentation is the next step.

The assessment service omits authentication, payment integration,
persistent refund transactions, frontend and managed database failover.
See [verification evidence](assessment-verification.md) for compliance,
deployment evidence and outstanding performance criteria.
