# ParikshaHub — Walkthrough Video Voiceover Script (Distinct UIs for All 4 Roles, ~1m 45s)

> Video file: `walkthrough-4k-all-roles.mp4` (1440×900, ~1m 45s — well under the 3-minute limit!)

---

## Timed Voiceover Script

### **[0:00 – 0:12] Intro & Login**
> "Hi, I'm Pratul. This is **ParikshaHub**, an event-driven recruitment exam platform running locally on OrbStack with React, TypeScript, Express, Prisma 7, PostgreSQL (with per-service least-privilege roles), Redis Streams, and BullMQ. Each of the four user roles gets its own dedicated workspace and signed HS256 JWT."

### **[0:12 – 0:42] Controller — Exam Operations Command Centre (Slate/Navy)**
> "First, signing in as the **Controller of Examinations** opens the deep-slate Operations Command Centre with **4,022 registered candidates** (4,000 from `pnpm scale-test` plus demo records), **10 / 10 active centres**, open OMR reviews, gateway fault status, and all six tabs. Let's run **Scenario 1** (idempotent payment callbacks → 1 ledger entry) and **Scenario 18** (rebuild merit list from history → exact match)—both pass live."

### **[0:42 – 1:02] Subject Expert / Admin — Evaluation Console (Emerald/Teal)**
> "Next, **Admin / Subject Expert** opens a completely different emerald-themed **Evaluation & OMR Review Console** that lands directly on the **OMR Review Queue** with evaluation-focused KPIs—no fault simulators or scenario panels—plus searchable Candidate Records."

### **[1:02 – 1:20] Candidate Helpdesk — Support Desk (Indigo)**
> "Signing in as **Candidate Helpdesk** opens the indigo **Candidate Support Desk**: no virtual clock and no developer console, just candidate lookup KPIs, QR verification, and the **Trace Inspector** to debug requests by `x-correlation-id`."

### **[1:20 – 1:45] Applicant — Personal Self-Service Portal (Royal Blue)**
> "Finally, signing in as applicant **`PH2026-DEMO-01`** opens a clean personal portal with a welcome banner, their own fee, admit card, centre, and result status—no candidate dropdown, no ops metrics, no console, and only **My Application** and **Verify Admit QR** tabs. Thanks for watching!"

---

## Merge Your Voice Audio (One Command)

Record your voice into `voice.m4a` (Voice Memos / QuickTime), then run:

```bash
ffmpeg -i walkthrough-4k-all-roles.mp4 -i voice.m4a \
  -c:v copy -c:a aac -shortest \
  parikshahub-walkthrough-final.mp4
```

Upload `parikshahub-walkthrough-final.mp4` to **Google Drive** (**Anyone with the link → Viewer**), add the link to [README.md](file:///Users/pratulmakar/Developer/assement/README.md), commit & push before **Sunday, 20 Dec 2026, 5:00 PM IST**, and submit the form!
