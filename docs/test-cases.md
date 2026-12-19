# ParikshaHub test cases

Every automated check in the repository, what it proves, how to run it, and its last result. Where a check proves less than its name suggests, the **Gap** column says so.

Last run: 19 Dec 2026 (runner and unit tests after the assertions were tightened). Local means the isolated stack (fresh database, seed 42). Live means https://parikshahub-six.vercel.app.

## How to run

| Suite | Command | Needs |
|---|---|---|
| Unit and property tests | `pnpm test` | nothing running |
| Scenario runner, all scenarios | `pnpm scenario -- --seed=42 --scenario=all` | full stack running |
| One scenario | `pnpm scenario -- --seed=42 --scenario=7` (or `privacy`) | full stack running |
| Load test | `pnpm load-test` (warm) and `pnpm load-test -- --cold` | full stack running, after `pnpm scenario` |
| Live scenarios | Scenarios tab in the UI, signed in as controller | live site |

The scenario runner wipes and re-seeds its database, so run it only against a local or throwaway stack. The live Scenarios tab works on top of existing data instead.

## 1. Unit and property tests (`tests/`)

Result: **10/10 pass.**

| ID | Test | Proves | Gap |
|---|---|---|---|
| U1 | Scoring formula | +1 correct, −0.25 wrong, 0 blank, +1 for a dropped question, any of several correct answers accepted | — |
| U2 | HMAC signature verification | A department webhook signature fails if the body is changed | — |
| U3 | Event upcasting v1 → v2 | An old-shape event is read correctly by new code (scenario 17) | — |
| U4 | Property test, 100 random sequences | Invariants 2 and 3 over random centres, candidates, accessibility needs and cancellations, using the same least-full rule as the service | Runs a copy of the allocation rules inside the test, not the real allocation service. Invariant 4 is not property-tested. |
| U5 | Token round-trip | A signed token keeps its subject and role | — |
| U6 | Tampered, truncated, expired tokens | A role swapped to admin, a changed signature, a missing signature and an expired token are all rejected | — |
| U7 | Fake `x-role` headers | `x-role: admin` grants nothing; a guarded route returns 401 | — |
| U8 | Candidate access guard | A candidate reaches only their own records (403 for anyone else); helpdesk reaches any | — |
| U9 | Operations guard | Candidate, helpdesk and hub tokens get 403 on operational routes; controller and admin pass; anonymous gets 401 | — |
| U10 | Gateway signature | A payment callback verifies only with the gateway's HMAC of that exact body | — |

## 2. Scenario runner (`scripts/scenario-runner.ts`)

The runner registers 40 candidates (one paying, the rest waived, some needing ground-floor seats or a scribe), 4 centres of 8 seats each and 2 shifts. The centres are small on purpose: 40 candidates cannot fit in one shift, so both shifts are used, and the remaining seats after a cancellation are tight. It then runs each scenario against the real services and finishes with the invariant checks in section 3.

Result: **all pass locally, with seeds 42 and 7.**

| ID | Scenario | What the runner does | Asserts | Remaining gap |
|---|---|---|---|---|
| S1 | Payment, duplicate callbacks | Starts a payment, sends two signed success callbacks at once, then one unsigned callback | Exactly 1 exam-fee ledger entry; unsigned callback gets 401 | The "one hour late" callback and a disagreement between callback and status query are not simulated |
| S2 | Deterministic allocation | Runs allocation twice from scratch | Both runs give identical candidate, centre, shift and seat; every candidate is seated; every shift is used; everyone who needs a ground-floor seat has one | 40 candidates, not 9 lakh |
| S3 | Centre cancellation | Cancels CTR-01 | Candidates at other centres keep their seat; every displaced candidate holds a new seat away from CTR-01 and exactly one valid card there; each is notified exactly once; nobody else is notified; the old QR shows invalid | — |
| S4 | Admit cards, worker killed | Starts bulk generation, starts and SIGKILLs an extra worker | Every candidate has a valid card (no gaps) and no one has two (no duplicates) | 40 cards, not 9 lakh |
| S5 | Photo update jumps the queue | Updates one candidate's photo | A new card version is VALID; the old card is INVALIDATED and its QR shows invalid | Does not prove it ran ahead of a bulk run in progress |
| S6 | Reads during generation | 10 parallel admit-card lookups during generation | Every response is 200 or 404, none fail | 10 reads, not thousands |
| S7 | Resumable, duplicate upload | Hub upload breaks after chunk 0, resumes, then sends the same batch again; another hub uploads a sheet for a shift the candidate does not sit | Duplicate batch reported as deduplicated; every uploaded image stored exactly once; readable sheets scored; the wrong-shift sheet is flagged WRONG_SHIFT and the candidate keeps exactly one score | — |
| S8 | Review queue | One unreadable sheet | Other sheets score without waiting; publishing returns 409 while a sheet needs review; resolving it finishes scoring | — |
| S9 | Objection refund | Files an objection, then two concurrent "upheld" calls | Exactly one objection fee and exactly one refund for that objection | Not run with 12,000 objections |
| S10 | Revised key | Revised key for S1: one question with two answers, one dropped | All S1 scores move to key v2; publishing returns 409 mid-rescore; every rescored mark carries a score trace | The trace is checked to exist, not its content |
| S11 | Scoring worker crash | SIGKILLs an extra scoring worker mid-rescore; replays a stale v1 job | All S1 sheets end on key v2; the stale job changes nothing | — |
| S12 | Publication at the announced minute | Publishes for one minute ahead | Result is 403 before the minute and 200 after; no SMS or department webhook goes out early | **Does not stop the scoring services** to prove lookups survive without them |
| S13 | SMS drops → WhatsApp | Simulator silently drops 5 SMS | Every silently dropped SMS has a delivered WhatsApp for the same message; WhatsApp goes only to candidates the SMS missed | The 100-per-second limit is not measured |
| S14 | Corrected revision, department down | Revision 1 goes out with S2's normalisation wrong (`injectShiftOffset`); the corrected run is published as revision 2 while DEPT-01 is down | Revision 2 ranks every candidate; some ranks change; the candidate sees revision 2, its reason and revision 1; DEPT-01's revision 2 delivery fails, then arrives signed after the outage on a retry | The outage is seconds, not a day |
| S15 | Late attendance | Marks a candidate absent after their sheet was uploaded | The sheet becomes FLAGGED_ABSENT and carries no score | **Out-of-order attendance** (an older record arriving after a newer one) is not tested or handled |
| S16 | Corrupt sheet | One corrupt sheet in the batch | It is set aside as CORRUPT without blocking the others, and exactly one operations alert appears at `GET /alerts` | — |
| S17 | Event versions side by side | Publishes a v1 and a v2 `CandidateAllocated` for a real allocation | The read model consumes both and projects the same centre and seat | — |
| S18 | Merit list rebuild | Deletes the merit list and rebuilds it | Rebuilt list matches the published one exactly | — |
| P1 | Candidate isolation (invariant 10) | Candidate A asks for candidate B's record, ledger, admit card, PDF and result; also anonymous and fake `x-role` requests | 403 for another candidate; 401 anonymous; 401 fake header; tampered token 401; candidate moving the clock 403; unsigned object-store read 403; notifications only the caller's own | Photo and answer-sheet files are covered by the object-store check, not by a per-candidate download test |

## 3. Invariant checks after every run (`checkAllInvariants`)

| Invariant | Checked after every run | Remaining gap |
|---|---|---|
| 1. Fee charged once, refund once | No candidate has two exam-fee entries; no objection has two refund entries | — |
| 2. No centre and shift overfilled | Allocated ≤ seats and ground-floor allocated ≤ ground-floor seats, for every centre and shift | — |
| 3. One seat per candidate | No candidate holds two active seats | — |
| 4. No sheet lost or scored twice | No sheet has two scores; no candidate is scored in two shifts; no corrupt, absent or wrong-shift sheet has a score; every sheet marked SCORED has its score (S7 also checks each uploaded image is stored once) | — |
| 5. Every mark traces to sheet, key and normalisation version | Every score has a sheet image, cites a key version that exists, and cites a normalisation run that exists | — |
| 6. Published only when final; nobody sees early | S8, S10 and S12 assertions | — |
| 7. Every correction is a numbered revision with a reason | Revisions run 1..n without gaps, each with a reason; no candidate-facing revision lacks a reason (S14 checks the candidate sees it) | — |
| 8. Replaced card invalid everywhere, including the QR | S3 and S5 assertions | Withdrawn *selections* not checked |
| 9. Notified once per channel, at least one channel | No duplicate on any channel; every result notification that is due ends DELIVERED on SMS or WhatsApp | — |
| 10. No one sees another candidate's data | P1 | — |

## 3a. Live Scenarios tab

The UI's Scenarios tab runs the same scenarios against the live site. Scenarios 12 and 14 now fail unless the outcome is right: 12 needs 403 before and 200 after the minute; 14 publishes a faulty revision and a corrected one, needs some ranks to change, and needs DEPT-01 to receive the corrected revision after its outage. Scenario 17 cannot publish to the event stream from a browser, so it points to the runner instead of claiming a pass.

## 4. Load test (`scripts/load-test.ts`)

Result lookups with each candidate's own token at concurrency 25 to 1,000, warm (`pnpm load-test`) and cold (`pnpm load-test -- --cold`, every lookup misses the cache). Measured 19 Dec 2026 on one laptop: about 20,000 lookups a second from cache with no errors up to 1,000 connections, about 12,000 cold, with connection resets from 500 cold connections. Full tables and where it struggles are in `docs/operations.md` section 2.

## 5. Live checks on 19 Dec 2026

| ID | Check | Result |
|---|---|---|
| L1 | All six services report healthy | Pass |
| L2 | Anonymous request for the candidate list | 401 (before the fix: 403) |
| L3 | Candidate list with a fake `x-role: admin` or `helpdesk` header | 401 (before the fix: 200, with email, phone and date of birth) |
| L4 | Anonymous changes to the clock, simulator faults, merit rebuild; anonymous reads of notifications and deliveries | 401 each |
| L5 | Unsigned payment callback | 401 |
| L6 | Object-store read, without credentials or with a guessed one | 403 |
| L7 | Admin token signed with the development secret from the public repo | 401 |
| L8 | Wrong password at login | 401 |
| L9 | Controller signed in: every tab loads; every staff read returns 200; a fault switch turned on and off | Pass |
| L10 | Scenarios tab, all 18 scenarios | 17 pass. Scenario 1 failed: the gateway's callback address pointed at the wrong container. Fixed in `9f7ac7f`; scenario 1 now passes. |
| L11 | Candidate `PH2026-DEMO-01` signed in: only their own tabs and record shown | Pass |
| L12 | Candidate reads their own record, ledger, admit card, PDF and notifications | 200 each |
| L13 | Candidate reads two other candidates' record, ledger, admit card, PDF and result | 403 each |
| L14 | Candidate asks for another candidate's notifications | Only their own returned |
| L15 | Candidate reads the candidate list, review queue, raw merit list, deliveries, objections, allocations | 403 each |
| L16 | Public merit list | No names or candidate IDs |
| — | Candidate attempting writes (clock, cancel centre, publish, pay or object for someone else) | Not run live: auto mode blocked writes against production. Covered locally by U9 and P1. |
