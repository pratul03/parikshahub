# ParikshaHub — Final Walkthrough Voiceover Script (~1m 35s)

> Video file: **`walkthrough-final.mp4`** (`1440×900`, `~1m 35s` — well under the 3-minute limit!)
> Every timestamp and number below matches the recorded video frame-for-frame.

---

## Timestamp-Synced Voiceover Script

### **`[0:00 – 0:09]` Intro & Controller Sign-In**
> "Hi, I'm Pratul. This is **ParikshaHub**, an event-driven recruitment exam platform built with React, Express, TypeScript, Prisma 7 with per-service least-privilege PostgreSQL roles, Redis Streams, BullMQ, and S3-compatible object storage—running locally on OrbStack. Let's sign in as the **Controller of Examinations**."

### **`[0:09 – 0:25]` Controller — Operations & Live Scenarios**
> "The Controller command centre shows **4,025 registered candidates**, **10 / 10 active centres**, **1 open OMR review**, and nominal gateway faults. In **Scenarios (1–18)**, let's run **Scenario 1**—duplicate signed payment callbacks produce exactly one `EXAM_FEE` ledger entry—and **Scenario 6**—twenty parallel admit-card lookups succeed with zero errors. Both pass live."

### **`[0:25 – 0:45]` Subject Expert / Admin — Evaluation & OMR Resolution**
> "Signing in as **Subject Expert** opens the emerald **Evaluation & OMR Review Console**, landing directly on the **OMR Review Queue**. We see **3 answer keys**, **10 sheets scored**, and **1 open unreadable sheet**. Clicking **Resolve & Score Sheet** immediately resolves it—open reviews drop to **0**, resolved sheets rise to **4**, and total sheets scored jumps to **11**."

### **`[0:45 – 1:18]` Candidate Helpdesk — Server-Side Search & Trace Inspector**
> "Next, **Candidate Helpdesk** opens the indigo **Support Desk**—no virtual clock and no developer console. Typing `DEMO` searches **all 4,026 candidates server-side** and returns **21 matches** immediately, followed by the **Trace Inspector** for debugging requests by `x-correlation-id`."

### **`[1:18 – 1:35]` Applicant (`PH2026-DEMO-01`) — Real Photo, PDF & QR Check**
> "Finally, signing in as applicant **`PH2026-DEMO-01`** opens a clean personal portal with their **real S3-backed portrait photo**, **Upload New Photo** file picker, **Download Admit Card (PDF)** button, assigned centre **`CTR-06`**, shift **`SHIFT-2`**, seat **134**, and a scannable **QR code**. Clicking **Verify QR** confirms **`VALID ADMIT CARD`**. Thanks for watching!"

---

## Merge Your Voice Audio (One Command)

Record your voice into `voice.m4a` (Voice Memos / QuickTime), then run:

```bash
ffmpeg -i walkthrough-final.mp4 -i voice.m4a \
  -c:v copy -c:a aac -shortest \
  parikshahub-walkthrough-final.mp4
```

Upload `parikshahub-walkthrough-final.mp4` to **Google Drive** (**Anyone with the link → Viewer**), add the link to [README.md](file:///Users/pratulmakar/Developer/assement/README.md), commit & push before **Sunday, 20 Dec 2026, 5:00 PM IST**, and submit the form!
