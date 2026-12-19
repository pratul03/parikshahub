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
The UI (`http://localhost:3000`) includes a **Demo Role** selector in the header (no password required in dev mode):
- `Controller of Exams` — run allocation, cancel centres, trigger admit cards, publish results, control virtual clock
- `Admin / Expert` — resolve human review queue, manage answer keys, inspect simulator faults & traces
- `Candidate` — switch between 20 seeded demo candidates (`PH2026-...`), update photo, view admit card & results
- `Helpdesk` — inspect candidate status, QR verification, and correlation traces

## Links
- **GitHub Repository**: https://github.com/pratul03/parikshahub
- **Live URL**: https://parikshahub-six.vercel.app/
- **Walkthrough Video**: `<Add Google Drive / Loom link before submission>`

## Documentation Index
- [Solution Document](docs/solution.md) — Requirements, conflicts resolved, architecture diagram, ADRs, scenario table, limitations, AI usage
- [OpenAPI Specification](docs/openapi.yaml) — All public, internal, and department endpoints
- [Event & Queue Catalogue](docs/events.md) — Event schemas, v1/v2 versioning, producers/consumers, retry/DLQ rules, department HMAC verification
- [Operations Document](docs/operations.md) — Load test numbers, scaling to 9 lakh applicants, bottlenecks, monitoring, and cost estimate
