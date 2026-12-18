# Operations Document

## 1. Local / Containerized Setup
The platform runs via `docker compose up --build` (or `npm run dev:local` natively) with:
- PostgreSQL 16/18 (5 isolated schemas: `app_svc`, `alloc_svc`, `scoring_svc`, `notif_svc`, `read_svc`)
- Redis 7 (Streams event broker, BullMQ queues, Virtual Clock, read-model cache)
- MinIO / Local S3 (photos, scan batches, admit card PDFs)
- 5 Express/TypeScript services + standalone scalable `admit-worker` and `scoring-worker` + `simulators` + React/Vite UI

## 2. Scaled-Down Load Test Results (Observed Locally)
Executed `npm run load-test` against `read-model-service` (`/results/:candidateId`, backed by Redis cache + PostgreSQL `read_svc.result_views`) on Apple Silicon Mac:

| Concurrency | Total Requests | Elapsed (s) | Throughput (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Errors |
|---|---|---|---|---|---|---|---|
| 25 | 500 | 0.06 | 7,711 | 1.75 | 7.28 | 25.29 | 0 |
| 100 | 1,500 | 0.09 | 16,989 | 5.02 | 9.16 | 11.10 | 0 |
| 250 | 2,500 | 0.13 | 18,588 | 12.66 | 21.07 | 26.52 | 0 |
| 500 | 3,000 | 0.17 | 17,866 | 20.82 | 48.20 | 122.12 | 11 |

**Where the system starts to struggle**: At `concurrency=500`, throughput plateaus (~17.8k req/s), p99 jumps from `26.52ms` to `122.12ms`, and `11` socket/connection errors occur due to single-process Node.js event loop saturation and OS ephemeral port/backlog limits.

## 3. Scaling to Full Production (9 Lakh Applicants, 20 Lakh Lookups/Hour)
- **Result Day (20 lakh lookups/hr = ~555 req/s average, ~3,000–5,000 req/s burst)**:
  - A single `read-model-service` handles >15k req/s on Redis cache hits. Running 4–6 replicas behind a load balancer + CDN/API Gateway easily absorbs 20 lakh/hr with >10x headroom.
  - **What breaks first**: Cache misses at the exact publication minute (thundering herd). Mitigation: pre-warm `read:result:<candidateId>` in Redis during the `DRAFT -> SCHEDULED` window before `publishAt`.
- **Admit Card Release (9 lakh PDFs in 48 hours = ~5.2 PDFs/sec average)**:
  - With 10 `admit-worker` replicas at concurrency 10 (~50–100 PDFs/sec), 9 lakh PDFs complete in **~2.5 to 5 hours**, leaving ample buffer.
  - Priority lane (`priority: 1`) ensures photo updates & centre cancellations finish in <1 second even during the bulk run.
- **Notifications (9 lakh within 30 minutes = 500/sec)**:
  - Note: A single SMS vendor capped at **100/sec** takes `900,000 / 100 = 9,000s = 2.5 hours`. To meet 30 minutes, we either provision 5 SMS vendor accounts/routes (5 × 100/s = 500/s) or route overflow to WhatsApp/Email queues.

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
