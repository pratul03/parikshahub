-- Result notifications and department webhooks are held until the announced
-- publication minute (Invariant 6), and failed department deliveries are
-- retried by a sweeper on a schedule that outlasts a day-long outage (Scenario 14).

ALTER TABLE "notif_svc"."notifications"
  ADD COLUMN "send_after" TIMESTAMPTZ;

CREATE INDEX "notifications_status_send_after_idx"
  ON "notif_svc"."notifications" ("status", "send_after");

ALTER TABLE "notif_svc"."department_deliveries"
  ADD COLUMN "send_after" TIMESTAMPTZ,
  ADD COLUMN "next_attempt_at" TIMESTAMPTZ,
  ADD COLUMN "updated_at" TIMESTAMPTZ NOT NULL DEFAULT now();

CREATE INDEX "department_deliveries_status_next_attempt_at_idx"
  ON "notif_svc"."department_deliveries" ("status", "next_attempt_at");
