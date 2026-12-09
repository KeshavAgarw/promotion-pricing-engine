# Assessment verification through Phase 10D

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
| R04 | 40 golden carts | **PASS** | Phase 10D full mode passed all 40 golden carts, G01 through G40, with zero failures. | 8B, 8C, 10D |
| R05 | At least eight distinct greedy counterexamples | **PASS** | Phase 10D confirmed eight counterexamples, G33–G40, each beating nominal-savings greedy selection. | 8B, 8C, 10D |
| R06 | 1,000 identical deterministic executions | **PASS** | The strengthened runner-covered test compared 1,000 same-order executions and 1,000 shuffled-rule executions against the same complete result and trace. | 8C |
| R07 | Exact unit/line allocation and partial refunds | **PASS** | 2,000 seeded quotes reconciled totals and refunded the original net amounts in two orders. G28 allocates 333/333/334 and refunds 666. | 8B, 8C |
| R08 | Immutable historical versions and 200 exact quote replays | **PASS** | The local full assessment independently verified 200 exact persisted historical quote replays. | 8B, 8C, 10D |
| R09 | Atomic rule publication across two replicas | **PASS** | Both replicas served verified traffic. Local full mode checked 176 continuous quotes, 48 post-publication quotes and one held old quote. Publication failure boundaries passed. | 8B, 10D |
| R10 | 200 concurrent confirmations with one restricted redemption | **PASS** | Three local rounds sent 200 concurrent requests each. Each reconciled one order, one visit, one restricted redemption, one winning key and 199 replacement quotes. | 8B, 10D |
| R11 | Purchase idempotency and rollback | **PASS** | PostgreSQL tests cover same-key retries, payload conflicts, injected rollback and retries after losing the committed response. | 8B, 8C |
| R12 | Replica and PostgreSQL restart/recovery | **PASS** | Local full mode confirmed both backends and PostgreSQL recovered, including quote replay, historical rules, order and redemption state and recovery of a lost purchase response. | 8B, 10D |
| R13 | Independent invariant checker | **PASS** | All 12 negative checker tests passed in local full mode. Earlier independent comparisons covered 250 seeded small cases. | 8B, 8C, 10D |
| R14 | Reproducible seeded fixtures and assessment runner | **PASS** | Local full mode passed 170 automated tests with real PostgreSQL and zero failures or skips. Golden, generator and checker commands are in the README. The k6 fixture uses 30 lines and 500 rules. | 8B, 10D |
| R15 | Clean checkout builds and starts as a two-replica Docker deployment | **PASS** | Clean local clone built a runtime image. A fresh Compose stack started all four services, applied three migrations and exercised both identical backend images with zero backend mounts. Cloud build required a temporary proxy CA secret and VFS disk cleanup. | 8C |
| R16 | Unmodified Compose build on a separate deployment host | **NOT VERIFIED** | The Cloud build needed a temporary CA override. No separate deployment host was measured. | 8C |
| R17 | Reproducible 60-second sustained load command | **PASS** | README defines the separate-generator command, the 12-second warm-up, 60 measured seconds, the exported fixture and result accounting. | 8A, 8C |
| R18 | Sustain 200 successful pricing requests per second | **FAIL** | Cloud sustained 136.583 successful requests/s and local sustained 91.833 at 200 offered requests/s. | 8A, 10C |
| R19 | Sustained quote latency below 50 ms p95 | **FAIL** | Successful quote p95 was 5,621.819 ms in Cloud and 7,895.391 ms locally. | 8A, 10C |
| R20 | Performance diagnosis on separate generator/application hosts | **PARTIAL** | Cloud collected same-host profiling and ran an isolated static generator control. The shared-laptop run collected zero profiling samples. A separate-host durable run and per-process CPU/statement attribution are pending. | 8A, 10C |
| R21 | Read-only historical draft rule simulation | **PASS** | Five PostgreSQL integration tests and HTTP smoke exercise confirmation-time context, safe aggregates and read-only behavior. | 9 |
| R22 | Level 3 property-based financial and optimality checks | **PASS** | 2,000 fast-check cases passed, including 500 exact independent price and tie-breaking comparisons. | 9 |
| R23 | Frontend and persistent refund transactions | **NOT VERIFIED** | Deferred by scope. Pure refund calculations are covered. | 9 |
| R24 | Final multistage image build via repository Dockerfile | **PASS** | Local Buildx history confirms a no-cache multistage Dockerfile build whose exported image digest matches both healthy replicas. | 9, 10A, 10D |

Sources use Phase 8A `ceb98f7`, Phase 8B `de05191`, and Phase 8C's
fresh verification. The [JSON report](assessment-verification.json)
contains the golden results, distributed observations, and measured
performance. Phase 8C reused the expensive Compose correctness run
because the production code and distributed harness are unchanged.
It strengthened the direct determinism test and reran the entire
163-test suite with real PostgreSQL, plus TypeScript
checks and the application build.

## Phase 8C image and Cloud constraints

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

The Phase 8A Cloud run offered **200 rps** for 60 seconds and delivered **136.583 successful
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
evidence. A fresh final-image Compose smoke was outstanding at the end of Phase 10A.

Phase 10A findings were R18 and R19 (**FAIL** for sustained throughput and
p95 latency), R20 (**PARTIAL** for separate-host performance diagnosis),
R16 and R24 (**NOT VERIFIED** for a separate-host Compose build and a
full final multistage build), and R23 (**NOT VERIFIED**, features outside
scope). The sustained performance run was reused unchanged from
Phase 8A.

## Phase 10C Windows verification

The assessment runner launches the repository's TypeScript compiler
through the current Node executable, avoiding Windows npm command-shim
resolution in `spawnSync`. Its arguments match the current npm
typecheck and build scripts. The 30-second Vitest timeout applies only
to the refund conservation test. Its 2,000 seeded quotes, two refund
orders and all assertions were preserved.

The local checks used Node.js 22.14.0. The package declares Node.js
24 or newer. Phase 10D verified the backend runtime on Node.js 24.
`npm run typecheck` and `npm run build` both exited 0. The first
`npm run assessment:quick` exited 1 in the sandbox after Node subprocess
launches returned `EPERM`. The retry outside the sandbox exited 0.
It passed 145 automated tests with zero failures or skips among the
selected tests, including the refund test and 12 negative checker tests.
All 40 golden carts passed, including eight greedy counterexamples.
Quick mode excludes PostgreSQL integration and Docker replica checks.

## Phase 10C local benchmark

The existing [local k6 export](../assessment-sustained-local.json) records
200 offered requests/s over 60 measured seconds after a 12-second warm-up,
with 30 cart lines and 500 active rules, matching the recorded Cloud
workload settings. Phase 10C reviewed the export without rerunning load.

| Metric | Phase 8A Cloud | Phase 10C local |
| --- | ---: | ---: |
| Successful requests | 8,195 | 5,510 |
| Successful requests/s | 136.583 | 91.833 |
| Successful quote latency p50 / p95 / p99 (ms) | 1,699.236 / 5,621.819 / 5,834.703 | 4,010.850 / 7,895.391 / 9,606.441 |
| Dropped iterations | 3,798 | 6,483 |
| Failed started requests | 0 | 8 |
| Search-budget failures | 0 | 0 |

The local run started 5,518 requests (91.967 started requests/s). The
eight errors represent 0.145% of started requests. Both runs missed the
targets of 200 successful requests/s and p95 below 50 ms.

k6 and the application shared laptop resources. The local run collected
zero profiling samples. The reported pool maxima were 10 active
connections and 190 waiting requests. Lookup latency was 2,806.926 ms
p95. These observations suggest database connection contention as a
possible local bottleneck. The local export cannot attribute latency to
pool acquisition or PostgreSQL WAL waits. Those were measured in the
Cloud run, which recorded 5,329.461 ms p95 pool acquisition and sampled
WAL write and sync waits.

## Phase 10D local full assessment

The [full assessment export](../assessment-full-local.json) returned
`ok: true`. Compose configuration and startup, TypeScript checking and
the application build passed. On host Node.js v22.14.0, all 170 tests
passed with real PostgreSQL, zero failures and zero skips, including 12
negative checker tests. All 40 golden carts passed, including eight
greedy counterexamples. The host suite still has no Node.js 24 run in
this phase.

Publication, distributed consistency and restart recovery passed.
Both replicas served traffic, and 200 persisted historical quotes
replayed exactly. Each of three rounds of 200 concurrent redemption
requests produced one purchase, one restricted redemption and 199
replacement quotes.

A live check after recovery found all four Compose services healthy.
The Nginx health endpoint returned `{"status":"ok"}`. Both backends
ran Node.js v24.23.0 and shared image `b28c9d8bc65f`.

Buildx record `3oxbb7z92wy02sygusej4v8a8` identifies the repository
`Dockerfile` and revision `e28d5f4b0d15b286f6fe758c6278144cdb0fe8fb`.
It completed all 16 steps with caching disabled, including `npm ci`
and `npm run build && npm prune --omit=dev`. Its logs exported
`sha256:b28c9d8bc65fda95520d1cbbf2e35a2e94ce3c74ce4e5d689bf2dfcbfc324947`,
matching the inspected image. The Dockerfile, files copied into the image,
and Compose configuration match that revision. The full assessment reused
the image with `docker compose up --no-build --wait`. The separate-host
Compose build remains unverified.

The full assessment sampled 25 diagnostic quotes per endpoint.
Quote p95 was **15.083 ms** via Nginx, **15.151 ms** on backend1 and
**13.503 ms** on backend2. These probes measure latency during correctness
checks. The separate 60-second k6 runs remain the sustained performance
evidence. Both the 200 successful requests/s and sub-50 ms p95 targets
remain unmet.
