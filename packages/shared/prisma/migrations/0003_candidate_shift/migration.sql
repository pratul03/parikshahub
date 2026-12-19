-- Scoring keeps each candidate's allocated shift (from allocation events), so a
-- sheet uploaded for any other shift is flagged instead of scored (Invariant 4).

CREATE TABLE "scoring_svc"."candidate_shifts" (
    "candidate_id" UUID NOT NULL,
    "shift_id" TEXT NOT NULL,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "candidate_shifts_pkey" PRIMARY KEY ("candidate_id")
);
