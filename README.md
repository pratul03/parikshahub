# ParikshaHub — Saptagiri State Recruitment Board Platform

Event-driven, fault-tolerant recruitment examination platform covering candidate registration, idempotent fee & objection ledger, deterministic centre allocation, priority admit card generation, resumable OMR scan ingestion, versioned answer key scoring, normalisation, gated result publication, and multi-channel notifications.

## Quick Start (One Command)

### Option A: Container Runtime (Docker Compose)
```bash
git clone https://github.com/pratul03/parikshahub.git && cd parikshahub
docker compose up --build
```
This starts PostgreSQL, Redis, all 5 domain services, workers, fault-injectable simulators (with built-in S3-compatible store), Prisma migrations (`prisma migrate deploy`), demo seed data, the React frontend, and Caddy reverse proxy (`http://localhost:80`).

### Option B: Local Runtime (Node.js 22+, pnpm, PostgreSQL, Redis)
```bash
pnpm install
pnpm migrate
pnpm dev:local
```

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
  pnpm load-test
  ```

## Scaling Workers Independently
With Docker Compose:
```bash
docker compose up -d --scale admit-worker=3 --scale scoring-worker=4
```
Locally, start additional worker processes in separate terminals:
```bash
pnpm exec tsx services/allocation-service/src/worker.ts
pnpm exec tsx services/scoring-service/src/worker.ts
```

## Demo Logins / Roles
Sign in on the UI (`http://localhost:3000`, or the live URL). Every API call carries a signed token (HS256, 12 h); services ignore any `x-role` header.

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
- **Live URL**: https://parikshahub-six.vercel.app/
- **Walkthrough Video**: `<Add Google Drive / Loom link before submission>`

## Documentation Index
- [Solution Document](docs/solution.md) — Requirements, conflicts resolved, architecture diagram, ADRs, scenario table, limitations, AI usage
- [OpenAPI Specification](docs/openapi.yaml) — All public, internal, and department endpoints
- [Event & Queue Catalogue](docs/events.md) — Event schemas, v1/v2 versioning, producers/consumers, retry/DLQ rules, department HMAC verification
- [Test Cases](docs/test-cases.md) — Every unit test, scenario and invariant check, what each proves, its last local and live result, and its gaps
- [Operations Document](docs/operations.md) — Load test numbers, scaling to 9 lakh applicants, bottlenecks, monitoring, and cost estimate
