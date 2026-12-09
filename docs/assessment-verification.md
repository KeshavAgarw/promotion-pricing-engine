# Phase 8C assessment verification

The matrix covers the requirements provided in this project. PASS means a
recorded check met its scope. FAIL means a measured criterion was missed.
PARTIAL means only part of the claim was verified. NOT VERIFIED means
there is no supporting run in this environment. The golden fixtures are
self-authored.

| ID | Requirement | Status | Evidence | Source |
|---|---|---|---|---|
| R01 | TypeScript service, PostgreSQL migrations and durable quote API | **PASS** | TypeScript and application builds passed. All three migrations ran on a fresh database. HTTP smoke persisted a quote priced at 400 minor units. | 8C |
| R02 | Rule models and promotion eligibility | **PASS** | Golden and integration tests cover product/category, percentage/fixed, Buy X Get Y, bundles, thresholds, UTC visits and the exact 30-day cooldown. | 8B, 8C |
| R03 | Exact best-price search and deterministic ties | **PASS** | 2,100 exhaustive candidate-set comparisons and 250 independent end-to-end comparisons passed. Search-budget exhaustion is explicitly rejected. | 8B, 8C |
| R04 | 40 golden carts | **PASS** | 40 passed and 0 failed. The golden fixture source contains G01 through G40. | 8B, 8C |
| R05 | At least eight distinct greedy counterexamples | **PASS** | 8 counterexamples, G33–G40, each beat the documented nominal-savings greedy strategy. | 8B, 8C |
| R06 | 1,000 identical deterministic executions | **PASS** | The strengthened runner-covered test compared 1,000 same-order executions and 1,000 shuffled-rule executions against the same complete result and trace. | 8C |
| R07 | Exact unit/line allocation and partial refunds | **PASS** | 2,000 seeded quotes reconciled totals and refunded the original net amounts in two orders. G28 allocates 333/333/334 and refunds 666. | 8B, 8C |
| R08 | Immutable historical versions and 200 exact quote replays | **PASS** | The real Compose harness independently checked 200 persisted historical replays. Fresh-image HTTP smoke also persisted and replayed a quote. | 8B, 8C |
| R09 | Atomic rule publication across two replicas | **PASS** | Both replicas served verified traffic. The harness checked one deliberately held old quote and 48 explicitly post-publication quotes, plus concurrent publication and failure boundaries. | 8B |
| R10 | 200 concurrent confirmations with one restricted redemption | **PASS** | Three Nginx-routed rounds of 200 attempts each reconciled one order, visit and restricted redemption, with 199 persisted reconfirmation quotes and the winning retry. | 8B |
| R11 | Purchase idempotency and rollback | **PASS** | PostgreSQL tests cover same-key retries, payload conflicts, injected rollback and retries after losing the committed response. | 8B, 8C |
| R12 | Replica and PostgreSQL restart/recovery | **PASS** | Compose exercised peer loss, stopped and restarted replicas, and recovered durable quotes, rule versions, orders and redemptions after restarting PostgreSQL. | 8B |
| R13 | Independent invariant checker | **PASS** | 12 negative tests detected corrupt evidence. 250 seeded end-to-end comparisons checked exact small-case results, determinism and refund invariants. | 8B, 8C |
| R14 | Reproducible seeded fixtures and assessment runner | **PASS** | Phase 8B full mode reported 163 passes with zero skips. Golden, generator and checker commands are in the README. The k6 fixture uses 30 lines and 500 rules. | 8B |
| R15 | Clean checkout builds and starts as a two-replica Docker deployment | **PASS** | Clean local clone built a runtime image. A fresh Compose stack started all four services, applied three migrations and exercised both identical backend images with zero backend mounts. Cloud build required a temporary proxy CA secret and VFS disk cleanup. | 8C |
| R16 | Unmodified Compose build on a separate deployment host | **NOT VERIFIED** | The Cloud build needed a temporary CA override. No separate deployment host was measured. | 8C |
| R17 | Reproducible 60-second sustained load command | **PASS** | README defines the separate-generator command, the 12-second warm-up, 60 measured seconds, the exported fixture and result accounting. | 8A, 8C |
| R18 | Sustain 200 successful pricing requests per second | **FAIL** | 200 rps offered yielded 136.583 successful rps, 8,195 successes and 3,798 dropped iterations in 60 seconds. | 8A |
| R19 | Sustained quote latency below 50 ms p95 | **FAIL** | Measured p95 was 5,621.819 ms. Started-request failures and search-budget failures were both zero. | 8A |
| R20 | Performance diagnosis on separate generator/application hosts | **PARTIAL** | Same-host profiling and an isolated static generator control passed. A separate-host durable run and per-process CPU/statement attribution are pending. | 8A |
| R21 | Level 3, frontend and persistent refund transactions | **NOT VERIFIED** | Deferred by scope. The assessment covers the existing pure refund calculations. | 8B, 8C |

Sources use Phase 8A `ceb98f7`, Phase 8B `de05191`, and Phase 8C's
fresh verification. The [JSON report](assessment-verification.json)
contains the golden results, distributed observations, and measured
performance. Phase 8C reused the expensive Compose correctness run
because the production code and distributed harness are unchanged.
It strengthened the direct determinism test and reran the entire
163-test suite with real PostgreSQL, plus TypeScript
checks and the application build.

## Final image and Cloud constraints

The build used a clean clone. Both backends ran image
`sha256:2e2a5a33c82f5f558dce4b6f2659793cb24680d87fd33f129797d5f88c906fda` with zero backend mounts. Nginx reached both
replicas, and the smoke test created a rule version, published it,
persisted a quote and replayed it exactly. The fresh PostgreSQL volume
applied all three migrations. A temporary BuildKit CA secret allowed
npm to use the Cloud proxy. VFS disk exhaustion interrupted the initial
build and fresh database initialization. After reclaiming disposable
Docker containers and build cache, the clean build and startup passed.
The existing PostgreSQL volume was preserved.

## Sustained performance and trade-off

The 60-second run offered **200 rps** and delivered **136.583 successful
rps** at **5,621.819 ms p95**, with **3,798 dropped iterations** and zero
failed started requests or search-budget failures. The two-core,
8-GiB shared Cloud environment averaged 1.946 CPU cores and peaked at
about 3.75 GiB. Sampled pool acquisition reached 5,329.461 ms p95
across checkouts. PostgreSQL samples showed repeated WAL write and sync
waits. Candidate generation, optimisation and allocation each stayed
at or below 1.533 ms p95. The timing spans overlap.

Quote insertion now returns only the generated timestamp. Optional LZ4
compression applies to new quote rows where supported. Shared encoded
response JSON was tried and reverted after the throughput comparison.
Durable commit settings stayed enabled. The next step is a separate
k6 host with per-process CPU, PostgreSQL statement and WAL measurements
under the same durability settings.

The pricing engine computes in memory. The full quote requires
PostgreSQL for the authoritative version pointer, customer history where
applicable, and durable persistence before acknowledging success.
The pointer read provides replica consistency and contributes to
database traffic on each quote.

## Phase 9 verification

The final run passed **170 tests across 12 files**, with PostgreSQL
enabled and zero skips. It includes five simulation integration tests
and two fast-check properties. The properties completed **2,000**
generated financial cases, including **500** exact independent
comparisons. The golden runner passed all **40** carts with **8** greedy
counterexamples. The independent checker CLI, TypeScript check and
application build passed. An earlier full-suite run overlapped with a
Docker build that exhausted Cloud disk and the existing concurrent
purchase test fell short of its expected response count. The full suite
passed when run separately.

The multistage Dockerfile build was blocked by the Cloud VFS storage
limit, including a retry with the temporary Cloud CA secret. For the
runtime check, the compiled Phase 9 application and migrations were
packaged on the previously verified Phase 8C runtime image. Both
Compose replicas ran that same image with zero backend mounts, applied
all four migrations to a disposable PostgreSQL database, and returned
identical simulation results through Nginx. The draft reduced a
confirmed order from 1,000 to 900 minor units (−10.00%), and the active
version stayed in place. This verifies the Phase 9 container runtime
and migration path. The complete multistage Phase 9 image build remains
unverified.

The sustained load test was reused from Phase 8A because simulation adds
a separate endpoint and does not alter ordinary quote pricing or
persistence. Its throughput and latency requirements remain **FAIL**.

## Phase 10A submission check

The final packaging run passed **170 tests in 12 files** with real
PostgreSQL and zero skips, along with the TypeScript check and build.
Quick assessment passed the golden pack (40 cases, eight greedy
counterexamples), TypeScript, build and automated checks. Quick mode
skipped PostgreSQL and distributed checks by design. The separate
automated run covered PostgreSQL. Unchanged distributed functionality
retains its Phase 8B, 8C and 9 evidence.

The Phase 10A no-cache Docker build used a clean export from the
Phase 9 commit, with application and packaging inputs identical to
the final submission. Docker VFS exhausted disk while preparing the
`RUN npm ci` layer. The original Compose deployment remained healthy,
and the Phase 9 fallback smoke remains the available Phase 9 runtime
evidence. A fresh final-image Compose smoke remains outstanding.

Open findings are R18 and R19 (**FAIL** for sustained throughput and
p95 latency), R20 (**PARTIAL** for separate-host performance diagnosis),
R16 and R24 (**NOT VERIFIED** for a separate-host Compose build and a
full final multistage build), and R23 (**NOT VERIFIED**, features outside
scope). The sustained performance run was reused unchanged from
Phase 8A.
