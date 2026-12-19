# Operations Document

## 1. Local / Containerized Setup
The platform runs via `docker compose up --build` (or `pnpm dev:local` natively) with:
- PostgreSQL 16/18 (5 isolated schemas: `app_svc`, `alloc_svc`, `scoring_svc`, `notif_svc`, `read_svc`)
- Redis 7 (Streams event broker, BullMQ queues, Virtual Clock, read-model cache)
- MinIO / Local S3 (photos, scan batches, admit card PDFs)
- 5 Express/TypeScript services + standalone scalable `admit-worker`, `scoring-worker` and `notification-worker` + `simulators` + React/Vite UI

## 2. Scaled-Down Load Test Results (measured 19 Dec 2026)
`pnpm load-test` sends result lookups (`GET /results/:candidateId` on `read-model-service`) at rising concurrency. Every request carries that candidate's own signed token, exactly as on result day, so the numbers include token verification. Setup: one read-model process, Postgres and Redis all on one Apple M4 laptop (10 cores, 16 GB), with the load generator on the same machine; 38 candidates with published results from `pnpm scenario`.

**Warm cache** (`pnpm load-test`): the result is in Redis, which is the normal case after a candidate's first lookup.

| Concurrency | Requests | Throughput (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Errors |
|---|---|---|---|---|---|---|
| 25 | 4,000 | 15,475 | 1.2 | 3.3 | 6.5 | 0 |
| 100 | 10,000 | 20,051 | 4.5 | 7.2 | 10.3 | 0 |
| 250 | 15,000 | 20,804 | 11.8 | 16.7 | 24.8 | 0 |
| 500 | 20,000 | 22,495 | 21.9 | 25.9 | 39.3 | 0 |
| 1,000 | 20,000 | 20,559 | 47.1 | 56.4 | 92.0 | 0 |

**Cold cache** (`pnpm load-test -- --cold`): each candidate's cached result is deleted just before the lookup, so every request goes to Postgres. This is the first minute after publication.

| Concurrency | Requests | Throughput (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Errors |
|---|---|---|---|---|---|---|
| 25 | 4,000 | 8,518 | 2.5 | 4.1 | 5.1 | 0 |
| 100 | 10,000 | 11,998 | 8.4 | 10.7 | 12.2 | 0 |
| 250 | 15,000 | 12,660 | 19.9 | 27.3 | 30.4 | 0 |
| 500 | 20,000 | 12,380 | 41.6 | 62.3 | 155.0 | 124 (connection resets) |
| 1,000 | 20,000 | 11,503 | 85.2 | 134.3 | 547.4 | 790 (resets, broken pipes, connect timeouts) |

**Where it starts to struggle.** A single read-model process tops out at about 20,000 lookups a second from cache and about 12,000 from the database. Beyond that, adding concurrency only adds queueing: latency doubles with each step while throughput stays flat. On the cold path, at 500 concurrent connections the process falls behind accepting connections and clients see resets; at 1,000 the p99 passes half a second. No request failed inside the service (its log has no errors), so the limit is one Node event loop, not Postgres. Caveats: the load generator shares the machine, and 38 candidates is a small, hot data set, so production numbers per process would be somewhat lower.

### 2b. 4,000-Candidate Deterministic Allocation Scale Test (`pnpm scale-test`)
Run against the local OrbStack stack (10 centres × 3 shifts = 6,000 total seats, 1,200 ground-floor seats; `SCALE_COUNT=4000 SCALE_SEED=42`):

| Metric | Measured Value |
|---|---|
| Candidates seeded (`eligible_candidates`) | 4,000 (413 ground-floor) in **419 ms** |
| Allocation Run 1 | **1,927 ms** (**2,076 candidates/sec**) |
| Allocation Run 2 (reset & re-run) | **2,304 ms** (**1,736 candidates/sec**) |
| Deterministic exact match (Run 1 vs Run 2) | **true** (all 4,000 seats identical) |
| Centre/shift overfills (Invariant 2) | **0** |
| Accessibility violations | **0** (413 / 413 received ground-floor seats) |

## 3. Scaling to Full Production (9 Lakh Applicants, 20 Lakh Lookups/Hour)
- **Result Day (20 lakh lookups/hr = ~555 req/s average, ~3,000–5,000 req/s burst)**:
  - Measured above: one `read-model-service` process serves ~20k lookups/s from cache and ~12k/s cold. Even the cold figure is ~20x the hourly average and 2–4x the burst, so 3–4 replicas behind a load balancer cover result day with room to lose one.
  - **What breaks first**: Cache misses at the exact publication minute (thundering herd). Mitigation: pre-warm `read:result:<candidateId>` in Redis during the `DRAFT -> SCHEDULED` window before `publishAt`.
- **Admit Card Release (9 lakh PDFs in 48 hours = ~5.2 PDFs/sec average)**:
  - With 10 `admit-worker` replicas at concurrency 10 (~50–100 PDFs/sec), 9 lakh PDFs complete in **~2.5 to 5 hours**, leaving ample buffer.
  - Priority lane (`priority: 1`) ensures photo updates & centre cancellations finish in <1 second even during the bulk run.
- **Notifications (9 lakh within 30 minutes = 500/sec)**:
  - Note: A single SMS vendor capped at **100/sec** takes `900,000 / 100 = 9,000s = 2.5 hours`. To meet 30 minutes, we either provision 5 SMS vendor accounts/routes (5 × 100/s = 500/s) or route overflow to WhatsApp/Email queues.
  - Sending runs in `notification-worker`, separate from the notification API, so it scales with `docker compose up -d --scale notification-worker=N`. The SMS limit is BullMQ's queue-wide limiter, so it stays at the vendor's 100/s however many copies run; extra copies help WhatsApp and department webhooks, and a second SMS route would be a second queue with its own limit. The scenario runner passes with two notification workers running.

## 4. How Marks & Money Stay Correct
- **Money**: `app_svc.ledger_entries` enforces `UNIQUE (entry_type, reference_id)`. Concurrent callbacks, delayed retries, and reconciliations cannot double-charge or double-refund.
- **Marks**: `scoring_svc.scores` records `(sheet_id, answer_key_version, normalisation_version, score_trace)`. `publication_state` gates release until `PENDING` and `NEEDS_REVIEW` counts are 0.

## 5. Monitoring & Alerts
- **Queue depth & DLQ**: Alert if any `*-dlq` length > 0 or `admit-card-jobs` / `scoring-jobs` lag > threshold.
- **Outbox lag**: Alert if `COUNT(*) FROM *.outbox_events WHERE published_at IS NULL AND created_at < NOW() - INTERVAL '10 seconds'` > 0.
- **SMS silent drop rate**: Alert if `FAILED_SILENT / SENT > 5%`.
- **Correlation tracing**: Any incident can be traced end-to-end via `GET /trace/:correlationId`.

## 6. Rough Monthly Cloud Cost (Active Exam Month)
- **Kubernetes / ECS (App, Alloc, Scoring, Notif, Read replicas + Workers)**: ~$250–$400/mo (auto-scaled down off-peak)
- **Managed PostgreSQL (Primary + 1 Read Replica, 200GB)**: ~$180/mo
- **Managed Redis (Cluster / High-Memory for 9 lakh cached results)**: ~$120/mo
- **Object Storage (S3, ~500GB scan images + PDFs + egress)**: ~$40/mo
- **Total**: **~$590–$740/month** during exam/result month (<$200/month off-season).
