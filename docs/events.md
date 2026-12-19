# Event & Queue Catalogue

## 1. Event Envelope & Versioning
All domain events are persisted in the producer's `outbox_events` table inside the same PostgreSQL transaction as domain state changes, then relayed to Redis Streams (`parikshahub:events`).

```json
{
  "eventId": "uuid",
  "eventType": "CandidateAllocated",
  "version": 2,
  "occurredAt": "2026-12-19T10:00:00.000Z",
  "correlationId": "uuid",
  "producer": "allocation-service",
  "payload": {}
}
```

### Event Versioning (`v1` -> `v2` Upcasting)
`upcastEvent()` in `@parikshahub/shared` upcasts `v1` events to `v2` on consumption so services producing `v1` and `v2` run side-by-side without breaking:
- `CandidateAllocated` (`v1` -> `v2`): Adds `seatType` (`GROUND_FLOOR` | `REGULAR`) and `scribeAssigned` from `v1` fields.
- `ResultPublished` (`v1` -> `v2`): Adds `revisionReason` defaulting from `reason`.

## 2. Domain Events

| Event | Version | Producer | Consumers | Key Payload Fields |
|---|---|---|---|---|
| `CandidateRegistered` | v1 | `application-service` | `allocation-service`, `scoring-service`, `notification-service`, `read-model-service` | `candidateId`, `rollNumber`, `name`, `dob`, `prefDistricts`, `needsGroundFloor`, `feeStatus` |
| `FeePaid` | v1 | `application-service` | `allocation-service` | `candidateId`, `paymentId`, `gatewayTxnId`, `amountPaise` |
| `CandidatePhotoUpdated` | v1 | `application-service` | `allocation-service` | `candidateId`, `photoKey`, `photoVersion`, `priority: true` |
| `ObjectionFiled` | v1 | `application-service` | (audit/outbox) | `objectionId`, `candidateId`, `shiftId`, `questionNo` |
| `ObjectionUpheld` | v1 | `application-service` | (audit/outbox) | `objectionId`, `candidateId`, `refundAmountPaise` |
| `CandidateAllocated` | v1 / v2 | `allocation-service` | `read-model-service`, `scoring-service` (records the candidate's shift; flags sheets for any other shift) | `candidateId`, `centreId`, `shiftId`, `seatNumber`, `seatType` |
| `AdmitCardInvalidated` | v1 | `allocation-service` | `read-model-service` | `candidateId`, `qrToken`, `version`, `reason` |
| `AdmitCardGenerated` | v1 | `admit-card-worker` | `read-model-service` | `candidateId`, `qrToken`, `pdfS3Key`, `version` |
| `CentreCancelledReallocated` | v1 | `allocation-service` | `notification-service`, `scoring-service` (records the new shift) | `candidateId`, `oldCentreId`, `newCentreId`, `newSeatNumber`, `version` |
| `CorruptSheetDetected` | v1 | `scoring-worker` | `notification-service` (raises an operations alert, `GET /alerts`) | `sheetId`, `candidateId`, `shiftId`, `reason` |
| `AbsentSheetFlagged` | v1 | `scoring-service` | (audit/outbox) | `candidateId`, `shiftId`, `sheetId` |
| `ResultPublished` | v1 / v2 | `scoring-service` | `notification-service`, `read-model-service` | `candidateId`, `revisionNumber`, `rawMarks`, `normalisedMarks`, `rank`, `publishAt`, `revisionReason` |
| `DepartmentSelectionUpdated` | v1 | `scoring-service` | `notification-service` | `departmentId`, `revisionNumber`, `reason`, `selectedCandidates` |

**Consumer Retry & DLQ**: Each stream consumer retries up to 3 times with backoff (`150ms * attempt`), then routes unprocessable messages to `parikshahub:events:dlq`. All consumers use `processed_events(event_id, consumer_name)` for idempotency.

## 3. Worker Queues (BullMQ)

| Queue | Worker | Priority / Rate Limit | Retry & DLQ |
|---|---|---|---|
| `admit-card-jobs` | `admit-card-worker` | `priority: 1` (photo update / cancel) vs `10` (bulk) | 4 attempts, exp backoff 300ms -> `admit-card-jobs-dlq` |
| `scan-ingest-jobs` | `scoring-worker` | FIFO | 4 attempts, exp backoff -> `scan-ingest-jobs-dlq` |
| `scoring-jobs` | `scoring-worker` | FIFO | 4 attempts, exp backoff -> `scoring-jobs-dlq` |
| `sms-dispatch-jobs` | `notification-service` | **100 jobs / 1000ms** | 4 attempts, exp backoff -> `sms-dispatch-jobs-dlq` |
| `whatsapp-dispatch-jobs` | `notification-service` | Concurrency 10 | 4 attempts, exp backoff -> `whatsapp-dispatch-jobs-dlq` |
| `dept-webhook-jobs` | `notification-service` | Concurrency 5 | 4 attempts, exp backoff -> `dept-webhook-jobs-dlq` |

## 4. How a Department Verifies a Notification
Every `POST` to a department's webhook includes:
- Header: `X-ParikshaHub-Signature: sha256=<hex-hmac>`
- Body: JSON payload of `DepartmentSelectionUpdated`

Verification in Node.js:
```ts
import { createHmac, timingSafeEqual } from 'node:crypto';
const expected = createHmac('sha256', SHARED_HMAC_SECRET).update(rawBody).digest('hex');
const actual = req.header('x-parikshahub-signature')?.replace(/^sha256=/, '') || '';
const valid = timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(actual, 'hex'));
```
