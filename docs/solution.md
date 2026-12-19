# ParikshaHub — Solution Document

## 1. Derived Requirements

From the brief, stakeholder quotes, invariants, and 18 scenarios, we derived the following core requirements:
1. **Strict Financial Idempotency**: Exam fee (₹500) and objection fee (₹100) / refund (₹100) must be backed by an append-only ledger with database-level uniqueness constraints `(entry_type, reference_id)` so concurrent callbacks, retries, and late settlements never double-charge or double-refund.
2. **Deterministic, Capacity-Safe Seat Allocation**: Allocation must sort eligible candidates deterministically (`applied_at ASC, candidate_id ASC`) and enforce `allocated_total <= total_capacity` and `allocated_ground_floor <= ground_floor_capacity` at the database constraint level.
3. **Minimal-Disruption Centre Cancellation**: Cancelling a centre must displace only candidates assigned to that centre, invalidate their old QR codes immediately, reallocate them, and issue priority notifications/admit cards.
4. **Priority-Aware Background Workers**: Bulk jobs (admit cards, scoring) must run in scalable workers with priority lanes so single urgent updates (photo change, centre cancellation) jump ahead of bulk runs.
5. **Resumable, Deduplicated Scan Ingestion & Poison-Pill Isolation**: District hub uploads must support chunked resume and batch checksum deduplication. Corrupt sheets go to DLQ/alerts without blocking the queue; unreadable sheets go to a human review queue.
6. **Gated, Traceable, Revisioned Results**: Every mark traces back to `(sheet_id, answer_key_version, normalisation_version)`. Results cannot be published while `PENDING` or `NEEDS_REVIEW` sheets remain, and cannot be viewed before `publish_at` (enforced via Virtual Clock). Post-publication fixes create numbered revisions and notify affected departments via HMAC-signed webhooks with retries.
7. **Isolated Read Models**: Admit card status, QR checks, and result lookups must be served from `read_svc` + Redis so peak traffic (20 lakh/hr) succeeds even if `scoring-service` is stopped.

## 2. Conflicts & Open Questions Resolved

| Conflict / Open Question | Decision & Reasoning |
|---|---|
| **Payment gateway callback vs status query disagree** | Trust the verified settlement state conservatively: `payments` tracks both, and `/payments/:id/reconcile` queries the gateway status endpoint. Ledger writes are gated by `UNIQUE (entry_type, reference_id)` so reconciliation and late callbacks converge idempotently. |
| **Unreadable sheets (3,000) vs rest of scoring** | Scoring of readable sheets proceeds immediately without waiting. However, **final result publication** is blocked (`409 Conflict`) until all non-absent, non-corrupt sheets (including resolved `review_queue` items) are scored, ensuring Invariant 6 holds. |
| **SMS (100/s, 2% silent drop) vs WhatsApp (reliable, costly)** | Primary dispatch uses rate-limited SMS (`100/sec` BullMQ limiter). A reconciliation job checks vendor delivery receipts; only `DROPPED` messages are automatically routed to WhatsApp. This keeps cost low while ensuring every candidate is reached on at least one channel without duplicates on the same channel. |
| **Centre cancellation 3 days prior** | Only displaced candidates are reallocated; all other 449 centres remain untouched to avoid mass confusion. |
| **Non-ground-floor candidates taking GF seats** | Allocation prefers non-ground-floor seats first for general candidates, preserving ground-floor capacity for `needs_ground_floor = true` candidates. |
| **Normalisation edge case (`shift_std === 0`)** | When all candidates in a shift score identically (`std = 0`), normalised score falls back to `overall_mean + (raw - shift_mean)` to avoid division by zero. |

## 3. Architecture Diagram

```mermaid
flowchart LR
  Web[React + Vite UI] --> AppSvc[application-service :4001]
  Web --> AllocSvc[allocation-service :4002]
  Web --> ScoringSvc[scoring-service :4003]
  Web --> ReadSvc[read-model-service :4005]

  AppSvc -->|Outbox| Broker[(Redis Streams)]
  AllocSvc -->|Outbox| Broker
  ScoringSvc -->|Outbox| Broker
  NotifSvc[notification-service :4004] -->|Outbox| Broker

  Broker --> AllocSvc
  Broker --> ScoringSvc
  Broker --> NotifSvc
  Broker --> ReadSvc

  AllocSvc -->|BullMQ Priority| AdmitW[admit-card-worker]
  ScoringSvc -->|BullMQ| ScanW[scoring-worker]
  NotifSvc -->|BullMQ 100/s| SmsW[notification-worker: SMS / WhatsApp / Dept webhooks]

  AdmitW --> S3[(S3-Compatible Store)]
  ScanW --> S3
  ReadSvc --> RedisCache[(Redis Cache)]
  ReadSvc --> PG[(PostgreSQL: 5 isolated schemas)]
```

## 4. Service & Worker Boundaries

- **`application-service` (`app_svc`)**: Owns candidate profiles, photos, fee/objection ledger. Chosen as the source of truth for applicant identity and money.
- **`allocation-service` (`alloc_svc`) + `admit-card-worker`**: Owns centres, shifts, capacity locks, deterministic seat assignments, and admit card lifecycle. Separated so heavy PDF/S3 generation scales independently in workers.
- **`scoring-service` (`scoring_svc`) + `scoring-worker`**: Owns scan batches, attendance, review queue, versioned answer keys, normalisation, and merit history. Separated so CPU/DB-heavy re-scoring never impacts read lookups.
- **`notification-service` (`notif_svc`) + `notification-worker`**: Owns channel deduplication, SMS rate-limiting, WhatsApp fallback, and HMAC-signed department webhook delivery. The service decides what is due (on the virtual clock) and enqueues it; the worker only sends and records the outcome, so on result day it scales on its own (`--scale notification-worker=N`) while BullMQ's queue-wide limiter keeps SMS at the vendor's 100/s however many copies run.
- **`read-model-service` (`read_svc`)**: CQRS projection + Redis cache. Owns zero write workflows; serves admit card status, QR checks, and gated results even when upstream services are down.

## 5. Architecture Decision Records (ADRs)

- **ADR-1: Redis Streams + BullMQ instead of Kafka/RabbitMQ** — Redis is already required in the tech stack. Using Redis Streams for domain events (consumer groups, persistence, DLQ) and BullMQ for prioritized/rate-limited worker queues avoids operating a second broker while providing full retry, backoff, and DLQ semantics.
- **ADR-2: Transactional Outbox in each service's PostgreSQL schema** — Guarantees a service's DB state and announced events never disagree even on crash between commit and publish.
- **ADR-3: PostgreSQL schema-per-service** — Enforces strict data ownership ("no service reads another's database") inside a single Postgres instance for zero-cost local/container setup, trivially splittable into separate DB instances at scale.
- **ADR-4: Virtual Clock in Redis** — Allows testing publication minute gates and deadlines deterministically without wall-clock waiting.
- **ADR-5: Signed bearer tokens, not trusted headers (Invariant 10)** — Every service verifies an HS256 token (Node `crypto`, no extra dependency) and authorises by role per route; a candidate token reaches only that candidate. Services call each other with short-lived `internal` tokens, scanning hubs with `hub` tokens. The payment callback is authenticated by the gateway's HMAC rather than a token, because the gateway is not a user. Secrets are generated on the server at deploy time and services refuse to start with the public defaults there (`REQUIRE_SECRETS=1`).
- **ADR-6: Spread candidates across shifts** — The brief fixes the order (district preference, then application time) but not which centre or shift inside a district. Allocation picks the centre-shift that is least full relative to its size, ties going to the earlier centre and shift, so the same data always gives the same seats. Filling shift 1 first would leave other shifts empty, but each shift has its own paper and normalisation only means something across shifts. A reset run invalidates the admit card of every candidate whose seat changed, so the next generation reissues exactly those cards. Scoring learns each candidate's shift from the same events and flags any sheet for another shift as WRONG_SHIFT instead of scoring it, so a candidate is never scored twice.

## 6. Scenario Coverage Table

| # | Scenario | Status | Verification |
|---|---|---|---|
| 1 | Payment timeout + duplicate callback | **PASS** | `pnpm scenario -- --scenario=1` |
| 2 | Deterministic allocation & re-run | **PASS** | `pnpm scenario -- --scenario=2` + `tests/invariants.test.ts` |
| 3 | Centre cancellation (displaced only, QR invalid) | **PASS** | `pnpm scenario -- --scenario=3` |
| 4 | Admit card worker killed mid-run | **PASS** | `pnpm scenario -- --scenario=4` (SIGKILLs live worker) |
| 5 | Photo update priority regeneration | **PASS** | `pnpm scenario -- --scenario=5` |
| 6 | Concurrent admit card status reads | **PASS** | `pnpm scenario -- --scenario=6` |
| 7 | Resumable chunked scan upload + dup batch | **PASS** | `pnpm scenario -- --scenario=7` |
| 8 | Unreadable sheets -> human review queue | **PASS** | `pnpm scenario -- --scenario=8` |
| 9 | Objections & idempotent refunds | **PASS** | `pnpm scenario -- --scenario=9` |
| 10 | Revised key (multi-answer + dropped Q) | **PASS** | `pnpm scenario -- --scenario=10` |
| 11 | Scoring worker crash mid-rescoring | **PASS** | `pnpm scenario -- --scenario=11` (SIGKILLs live worker) |
| 12 | Atomic publication gate + read isolation | **PARTIAL** | `pnpm scenario -- --scenario=12` checks 403 before and 200 after the minute and that no SMS or webhook leaks early. It does not stop the scoring services during lookups. |
| 13 | 100/s SMS + 2% silent drop -> WhatsApp | **PASS** | `pnpm scenario -- --scenario=13` |
| 14 | Post-pub normalisation fix + down dept | **PASS** | `pnpm scenario -- --scenario=14`: revision 1 with S2 normalised wrongly, revision 2 corrected; ranks change, candidate sees both with the reason, DEPT-01 gets it after its outage |
| 15 | Late out-of-order attendance flags absent | **PARTIAL** | Late attendance flags the sheet and it is never scored. Out-of-order attendance records are not handled (last write wins). |
| 16 | Corrupt sheet poison-pill isolation | **PASS** | `pnpm scenario -- --scenario=16`: set aside without blocking others; one operations alert at `GET /alerts` |
| 17 | Event versioning v1 & v2 side-by-side | **PASS** | `pnpm scenario -- --scenario=17` + unit test |
| 18 | Delete & rebuild merit list from history | **PASS** | `pnpm scenario -- --scenario=18` |

## 7. Known Bugs & Limitations
- **Demo staff accounts**: Staff log in with shared demo passwords (`DEMO_USERS`) published in the README so reviewers can use every role; a real board would use SSO. Candidates log in with roll number + date of birth, rate-limited per account. Tokens are stateless, so signing out does not revoke a token before its 12 h expiry.
- **Object store access check**: The built-in S3 store accepts a request whose SigV4 credential names its access key; it does not recompute the signature. It is also unreachable from the public proxy.
- **Out-of-order attendance**: Attendance records are applied as they arrive, so an older record that arrives after a newer one wins. A fix would keep `recordedAt` and ignore records older than the stored one.
- **Allocation runs inside the request**: `POST /allocations/run` allocates every candidate inside one HTTP request and transaction, not in a queued worker as the brief asks for bulk work. It is deterministic and idempotent, and at the tested size (40 candidates) it takes well under a second, but at 9 lakh one request would be slow and a crash would redo the whole run. The fix keeps the same algorithm: the endpoint enqueues an allocation job; an `allocation-worker` walks candidates in their fixed sort order in batches of, say, 5,000, commits each batch with its outbox events, and records the last candidate done, so a restarted worker resumes from there. Because each choice depends on the seats already taken, the batches run one after another (one worker at a time), which still keeps the API responsive and makes the run resumable.
- **Shared Prisma client and one backend image**: Every service uses one Prisma schema and client covering all five schemas, and all services run from one Docker image, so a deploy rebuilds and restarts every service. Ownership of tables is kept by convention (only the scenario runner reads across schemas), not enforced by the database. Next steps would be a Prisma schema and database user per service, granted only its own schema, and an image per service so CI restarts only what changed.
- **Scale of automated runs**: The scenario runner uses 40 candidates and 4 centres; 9-lakh behaviour is argued in `docs/operations.md`, not demonstrated.
- **PDF generation**: Admit card PDFs are lightweight structured PDF/text payloads stored in S3 rather than rendered with a headless browser or heavy PDF library.
- **Single-node Redis/Postgres**: Local tests run against a single Postgres and Redis instance; full 9-lakh scale requires connection pooling (PgBouncer) and read replicas as detailed in `docs/operations.md`.

## 8. AI Usage & Verification
AI coding assistance was used to scaffold service boilerplate, Prisma schemas/migrations, and documentation. Every invariant, SQL constraint, concurrency lock (`pg_advisory_xact_lock`), scoring/normalisation formula, and failure scenario was verified by running `pnpm test`, `pnpm scenario -- --seed=42 --scenario=all`, `pnpm load-test`, and live browser E2E checks across all 18 scenarios.
