# ParikshaHub — Saptagiri State Recruitment Board Platform

Event-driven, fault-tolerant recruitment examination platform covering candidate registration, idempotent fee & objection ledger, deterministic centre allocation, priority admit card generation, resumable OMR scan ingestion, versioned answer key scoring, normalisation, gated result publication, and multi-channel notifications.

## Quick Start (One Command, Runs Locally)

The platform runs entirely on your own machine; no cloud account or paid service is needed.

### Option A: Docker Compose (recommended)
```bash
git clone https://github.com/pratul03/parikshahub.git && cd parikshahub
docker compose up --build
```
This starts PostgreSQL, Redis, all 5 domain services, the admit-card, scoring and notification workers, fault-injectable simulators (with a built-in S3-compatible store), Prisma migrations, demo seed data, the React UI and a Caddy reverse proxy. Open **http://localhost** (through the proxy) or http://localhost:3000 (the UI directly). First build takes a few minutes.

### Option B: Node directly (Node.js 22+, pnpm, PostgreSQL, Redis already running)
```bash
pnpm install
# defaults: postgres://postgres:postgres@localhost:5432/parikshahub and redis://localhost:6379
# override with DATABASE_URL / REDIS_URL if yours differ
pnpm migrate
pnpm dev:local
```
Open http://localhost:3000.

## Running Tests, Scenario Runner, and Load Test

- **Unit & Property-Based Invariant Tests**:
  ```bash
  pnpm test
  ```
- **End-to-End Scenario Runner (all 18 scenarios, repeatable from seed)**:
  ```bash
  pnpm scenario -- --seed=42 --scenario=all
  # Or a single scenario:
  pnpm scenario -- --seed=42 --scenario=4
  ```
- **Scaled-Down Result Lookup Load Test** (run after `pnpm scenario` populates published results):
  ```bash
  pnpm load-test            # warm cache
  pnpm load-test -- --cold  # every lookup misses the cache
  ```
  Measured numbers and where the system starts to struggle are in [docs/operations.md](docs/operations.md#2-scaled-down-load-test-results-measured-19-dec-2026).

## Scaling Workers Independently
With Docker Compose:
```bash
docker compose up -d --scale admit-worker=3 --scale scoring-worker=4 --scale notification-worker=4
```
Any single component can also be stopped, killed or restarted on its own, e.g. `docker compose kill scoring-worker` during a re-score, then `docker compose start scoring-worker`.
Locally, start additional worker processes in separate terminals:
```bash
pnpm exec tsx services/allocation-service/src/worker.ts
pnpm exec tsx services/scoring-service/src/worker.ts
pnpm exec tsx services/notification-service/src/worker.ts
```

## Demo Logins / Roles
Sign in on the UI (http://localhost or http://localhost:3000). Every API call carries a signed token (HS256, 12 h); services ignore any `x-role` header.

| Role | Sign in with | Can do |
|---|---|---|
| Controller of Examinations | `controller` / `controller-demo-2026` | Allocation, centre cancellation, admit cards, normalisation, publication, virtual clock, simulator faults |
| Admin / Subject Expert | `admin` / `admin-demo-2026` | Answer keys, review queue, objections, everything operational except publishing |
| Helpdesk | `helpdesk` / `helpdesk-demo-2026` | Read any candidate's status, admit card, result, traces; no changes |
| Candidate | Roll number `PH2026-DEMO-01`, date of birth `1998-08-15` | Their own record, admit card, result and notifications only |

Any seeded candidate can sign in with their roll number and date of birth (a helpdesk login can look them up). Ten failed attempts lock an account for 15 minutes. Staff passwords come from `DEMO_USERS` (`username:password,...`) and can be changed per deployment.

**Secrets.** `JWT_SECRET`, `GATEWAY_SECRET`, `HMAC_SECRET` and `S3_ACCESS_KEY`/`S3_SECRET_KEY` default to public development values so `docker compose up` works with no setup. The deploy workflow generates real ones once on the server (`~/.parikshahub.env`, never committed) and sets `REQUIRE_SECRETS=1`, which makes every service refuse to start with the defaults.

## Links
- **GitHub Repository**: https://github.com/pratul03/parikshahub
- **Walkthrough Video**: `<Add Google Drive / Loom link before submission>`
- **Live deployment**: not required for this assessment; the platform is meant to be run locally as above. An optional demo copy was deployed at https://parikshahub-six.vercel.app/ and may be offline.

## Documentation Index
- [Solution Document](docs/solution.md) — Requirements, conflicts resolved, architecture diagram, ADRs, scenario table, limitations, AI usage
- [OpenAPI Specification](docs/openapi.yaml) — All public, internal, and department endpoints
- [Event & Queue Catalogue](docs/events.md) — Event schemas, v1/v2 versioning, producers/consumers, retry/DLQ rules, department HMAC verification
- [Test Cases](docs/test-cases.md) — Every unit test, scenario and invariant check, what each proves, its last local and live result, and its gaps
- [Operations Document](docs/operations.md) — Load test numbers, scaling to 9 lakh applicants, bottlenecks, monitoring, and cost estimate
