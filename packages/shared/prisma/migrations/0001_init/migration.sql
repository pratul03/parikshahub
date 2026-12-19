-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "alloc_svc";

-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "app_svc";

-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "notif_svc";

-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "read_svc";

-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "scoring_svc";

-- CreateTable
CREATE TABLE "app_svc"."outbox_events" (
    "id" UUID NOT NULL,
    "event_type" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "correlation_id" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "published_at" TIMESTAMPTZ,

    CONSTRAINT "outbox_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "app_svc"."processed_events" (
    "event_id" UUID NOT NULL,
    "consumer_name" TEXT NOT NULL,
    "processed_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "processed_events_pkey" PRIMARY KEY ("event_id","consumer_name")
);

-- CreateTable
CREATE TABLE "app_svc"."candidates" (
    "id" UUID NOT NULL,
    "roll_number" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "dob" DATE NOT NULL,
    "photo_key" TEXT NOT NULL,
    "photo_version" INTEGER NOT NULL DEFAULT 1,
    "pref_district_1" TEXT NOT NULL,
    "pref_district_2" TEXT NOT NULL,
    "pref_district_3" TEXT NOT NULL,
    "needs_ground_floor" BOOLEAN NOT NULL DEFAULT false,
    "needs_scribe" BOOLEAN NOT NULL DEFAULT false,
    "fee_waiver" BOOLEAN NOT NULL DEFAULT false,
    "fee_status" TEXT NOT NULL DEFAULT 'PENDING',
    "applied_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "candidates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "app_svc"."payments" (
    "id" UUID NOT NULL,
    "candidate_id" UUID NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "gateway_txn_id" TEXT,
    "amount_paise" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'INITIATED',
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "app_svc"."ledger_entries" (
    "id" UUID NOT NULL,
    "candidate_id" UUID NOT NULL,
    "entry_type" TEXT NOT NULL,
    "reference_id" TEXT NOT NULL,
    "amount_paise" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ledger_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "app_svc"."objections" (
    "id" UUID NOT NULL,
    "candidate_id" UUID NOT NULL,
    "shift_id" TEXT NOT NULL,
    "question_no" INTEGER NOT NULL,
    "proposed_answer" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "payment_status" TEXT NOT NULL DEFAULT 'PENDING',
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "refund_status" TEXT NOT NULL DEFAULT 'NONE',
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved_at" TIMESTAMPTZ,

    CONSTRAINT "objections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "alloc_svc"."outbox_events" (
    "id" UUID NOT NULL,
    "event_type" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "correlation_id" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "published_at" TIMESTAMPTZ,

    CONSTRAINT "outbox_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "alloc_svc"."processed_events" (
    "event_id" UUID NOT NULL,
    "consumer_name" TEXT NOT NULL,
    "processed_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "processed_events_pkey" PRIMARY KEY ("event_id","consumer_name")
);

-- CreateTable
CREATE TABLE "alloc_svc"."centres" (
    "id" TEXT NOT NULL,
    "district" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "total_seats" INTEGER NOT NULL,
    "ground_floor_seats" INTEGER NOT NULL,
    "is_cancelled" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "centres_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "alloc_svc"."eligible_candidates" (
    "candidate_id" UUID NOT NULL,
    "roll_number" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "photo_key" TEXT NOT NULL,
    "photo_version" INTEGER NOT NULL DEFAULT 1,
    "pref_district_1" TEXT NOT NULL,
    "pref_district_2" TEXT NOT NULL,
    "pref_district_3" TEXT NOT NULL,
    "needs_ground_floor" BOOLEAN NOT NULL DEFAULT false,
    "needs_scribe" BOOLEAN NOT NULL DEFAULT false,
    "is_eligible" BOOLEAN NOT NULL DEFAULT false,
    "applied_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "eligible_candidates_pkey" PRIMARY KEY ("candidate_id")
);

-- CreateTable
CREATE TABLE "alloc_svc"."shifts" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "exam_date" DATE NOT NULL,
    "start_time" TEXT NOT NULL,

    CONSTRAINT "shifts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "alloc_svc"."centre_shift_occupancy" (
    "centre_id" TEXT NOT NULL,
    "shift_id" TEXT NOT NULL,
    "total_capacity" INTEGER NOT NULL,
    "ground_floor_capacity" INTEGER NOT NULL,
    "allocated_total" INTEGER NOT NULL DEFAULT 0,
    "allocated_ground_floor" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "centre_shift_occupancy_pkey" PRIMARY KEY ("centre_id","shift_id")
);

-- CreateTable
CREATE TABLE "alloc_svc"."allocations" (
    "id" UUID NOT NULL,
    "candidate_id" UUID NOT NULL,
    "centre_id" TEXT NOT NULL,
    "shift_id" TEXT NOT NULL,
    "seat_number" INTEGER NOT NULL,
    "is_ground_floor" BOOLEAN NOT NULL DEFAULT false,
    "scribe_assigned" BOOLEAN NOT NULL DEFAULT false,
    "allocation_run_id" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "allocations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "alloc_svc"."admit_cards" (
    "id" UUID NOT NULL,
    "candidate_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "qr_token" TEXT NOT NULL,
    "pdf_s3_key" TEXT,
    "photo_version" INTEGER NOT NULL DEFAULT 1,
    "centre_id" TEXT NOT NULL,
    "shift_id" TEXT NOT NULL,
    "seat_number" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "invalidation_reason" TEXT,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "admit_cards_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "scoring_svc"."outbox_events" (
    "id" UUID NOT NULL,
    "event_type" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "correlation_id" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "published_at" TIMESTAMPTZ,

    CONSTRAINT "outbox_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "scoring_svc"."processed_events" (
    "event_id" UUID NOT NULL,
    "consumer_name" TEXT NOT NULL,
    "processed_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "processed_events_pkey" PRIMARY KEY ("event_id","consumer_name")
);

-- CreateTable
CREATE TABLE "scoring_svc"."candidate_info" (
    "candidate_id" UUID NOT NULL,
    "roll_number" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "dob" DATE NOT NULL,

    CONSTRAINT "candidate_info_pkey" PRIMARY KEY ("candidate_id")
);

-- CreateTable
CREATE TABLE "scoring_svc"."scan_batches" (
    "id" UUID NOT NULL,
    "hub_id" TEXT NOT NULL,
    "batch_checksum" TEXT NOT NULL,
    "total_sheets" INTEGER NOT NULL,
    "uploaded_chunks" JSONB NOT NULL DEFAULT '[]',
    "status" TEXT NOT NULL DEFAULT 'UPLOADING',
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "scan_batches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "scoring_svc"."attendance" (
    "candidate_id" UUID NOT NULL,
    "shift_id" TEXT NOT NULL,
    "centre_id" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "recorded_at" TIMESTAMPTZ NOT NULL,
    "synced_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "attendance_pkey" PRIMARY KEY ("candidate_id","shift_id")
);

-- CreateTable
CREATE TABLE "scoring_svc"."answer_sheets" (
    "id" UUID NOT NULL,
    "candidate_id" UUID NOT NULL,
    "shift_id" TEXT NOT NULL,
    "batch_id" UUID,
    "s3_key" TEXT NOT NULL,
    "image_checksum" TEXT NOT NULL,
    "raw_responses" JSONB,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "flag_reason" TEXT,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "answer_sheets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "scoring_svc"."review_queue" (
    "id" UUID NOT NULL,
    "sheet_id" UUID NOT NULL,
    "candidate_id" UUID NOT NULL,
    "shift_id" TEXT NOT NULL,
    "s3_key" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "resolved_responses" JSONB,
    "resolved_by" TEXT,
    "resolved_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "review_queue_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "scoring_svc"."answer_keys" (
    "id" UUID NOT NULL,
    "shift_id" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "key_type" TEXT NOT NULL,
    "answers" JSONB NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "answer_keys_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "scoring_svc"."normalisation_runs" (
    "id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "shift_stats" JSONB NOT NULL,
    "overall_mean" DOUBLE PRECISION NOT NULL,
    "overall_std" DOUBLE PRECISION NOT NULL,
    "reason" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "normalisation_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "scoring_svc"."scores" (
    "id" UUID NOT NULL,
    "candidate_id" UUID NOT NULL,
    "shift_id" TEXT NOT NULL,
    "sheet_id" UUID NOT NULL,
    "answer_key_version" INTEGER NOT NULL,
    "raw_marks" DOUBLE PRECISION NOT NULL,
    "correct_count" INTEGER NOT NULL,
    "wrong_count" INTEGER NOT NULL,
    "blank_count" INTEGER NOT NULL,
    "normalisation_version" INTEGER NOT NULL DEFAULT 0,
    "normalised_marks" DOUBLE PRECISION,
    "score_trace" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "scores_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "scoring_svc"."publication_state" (
    "id" UUID NOT NULL,
    "revision_number" INTEGER NOT NULL,
    "status" TEXT NOT NULL,
    "publish_at" TIMESTAMPTZ NOT NULL,
    "published_at" TIMESTAMPTZ,
    "reason" TEXT NOT NULL,
    "normalisation_version" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "publication_state_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "scoring_svc"."merit_list" (
    "id" UUID NOT NULL,
    "revision_number" INTEGER NOT NULL,
    "candidate_id" UUID NOT NULL,
    "rank" INTEGER NOT NULL,
    "normalised_marks" DOUBLE PRECISION NOT NULL,
    "wrong_count" INTEGER NOT NULL,
    "dob" DATE NOT NULL,
    "department_id" TEXT,
    "post_name" TEXT,
    "status" TEXT NOT NULL DEFAULT 'SELECTED',
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "merit_list_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "scoring_svc"."merit_history" (
    "id" UUID NOT NULL,
    "revision_number" INTEGER NOT NULL,
    "snapshot" JSONB NOT NULL,
    "reason" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "merit_history_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notif_svc"."outbox_events" (
    "id" UUID NOT NULL,
    "event_type" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "correlation_id" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "published_at" TIMESTAMPTZ,

    CONSTRAINT "outbox_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notif_svc"."processed_events" (
    "event_id" UUID NOT NULL,
    "consumer_name" TEXT NOT NULL,
    "processed_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "processed_events_pkey" PRIMARY KEY ("event_id","consumer_name")
);

-- CreateTable
CREATE TABLE "notif_svc"."candidate_contacts" (
    "candidate_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "phone" TEXT NOT NULL,

    CONSTRAINT "candidate_contacts_pkey" PRIMARY KEY ("candidate_id")
);

-- CreateTable
CREATE TABLE "notif_svc"."notifications" (
    "id" UUID NOT NULL,
    "candidate_id" UUID NOT NULL,
    "event_key" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "vendor_msg_id" TEXT,
    "payload" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notif_svc"."departments" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "webhook_url" TEXT NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "departments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notif_svc"."department_deliveries" (
    "id" UUID NOT NULL,
    "department_id" TEXT NOT NULL,
    "revision_number" INTEGER NOT NULL,
    "event_id" UUID NOT NULL,
    "payload" JSONB NOT NULL,
    "signature" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "last_error" TEXT,
    "delivered_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "department_deliveries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "read_svc"."processed_events" (
    "event_id" UUID NOT NULL,
    "consumer_name" TEXT NOT NULL,
    "processed_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "processed_events_pkey" PRIMARY KEY ("event_id","consumer_name")
);

-- CreateTable
CREATE TABLE "read_svc"."admit_card_views" (
    "candidate_id" UUID NOT NULL,
    "roll_number" TEXT NOT NULL,
    "candidate_name" TEXT NOT NULL,
    "photo_key" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "centre_id" TEXT,
    "centre_name" TEXT,
    "shift_id" TEXT,
    "shift_name" TEXT,
    "seat_number" INTEGER,
    "qr_token" TEXT,
    "pdf_s3_key" TEXT,
    "version" INTEGER NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "admit_card_views_pkey" PRIMARY KEY ("candidate_id")
);

-- CreateTable
CREATE TABLE "read_svc"."qr_registry" (
    "qr_token" TEXT NOT NULL,
    "candidate_id" UUID NOT NULL,
    "type" TEXT NOT NULL,
    "is_valid" BOOLEAN NOT NULL DEFAULT true,
    "invalid_reason" TEXT,
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "qr_registry_pkey" PRIMARY KEY ("qr_token")
);

-- CreateTable
CREATE TABLE "read_svc"."result_views" (
    "candidate_id" UUID NOT NULL,
    "revision_number" INTEGER NOT NULL,
    "roll_number" TEXT NOT NULL,
    "candidate_name" TEXT NOT NULL,
    "shift_id" TEXT NOT NULL,
    "raw_marks" DOUBLE PRECISION NOT NULL,
    "normalised_marks" DOUBLE PRECISION NOT NULL,
    "rank" INTEGER NOT NULL,
    "wrong_count" INTEGER NOT NULL,
    "answer_key_version" INTEGER NOT NULL,
    "normalisation_version" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "score_trace" JSONB NOT NULL DEFAULT '{}',
    "department_id" TEXT,
    "post_name" TEXT,
    "selection_status" TEXT NOT NULL,
    "publish_at" TIMESTAMPTZ NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "result_views_pkey" PRIMARY KEY ("candidate_id","revision_number")
);

-- CreateTable
CREATE TABLE "read_svc"."publication_meta" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "latest_revision" INTEGER NOT NULL DEFAULT 0,
    "publish_at" TIMESTAMPTZ,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "publication_meta_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "candidates_roll_number_key" ON "app_svc"."candidates"("roll_number");

-- CreateIndex
CREATE UNIQUE INDEX "candidates_email_key" ON "app_svc"."candidates"("email");

-- CreateIndex
CREATE UNIQUE INDEX "payments_idempotency_key_key" ON "app_svc"."payments"("idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "payments_gateway_txn_id_key" ON "app_svc"."payments"("gateway_txn_id");

-- CreateIndex
CREATE UNIQUE INDEX "ledger_entries_entry_type_reference_id_key" ON "app_svc"."ledger_entries"("entry_type", "reference_id");

-- CreateIndex
CREATE UNIQUE INDEX "objections_candidate_id_shift_id_question_no_key" ON "app_svc"."objections"("candidate_id", "shift_id", "question_no");

-- CreateIndex
CREATE UNIQUE INDEX "allocations_candidate_id_key" ON "alloc_svc"."allocations"("candidate_id");

-- CreateIndex
CREATE UNIQUE INDEX "allocations_centre_id_shift_id_seat_number_key" ON "alloc_svc"."allocations"("centre_id", "shift_id", "seat_number");

-- CreateIndex
CREATE UNIQUE INDEX "admit_cards_qr_token_key" ON "alloc_svc"."admit_cards"("qr_token");

-- CreateIndex
CREATE UNIQUE INDEX "admit_cards_candidate_id_version_key" ON "alloc_svc"."admit_cards"("candidate_id", "version");

-- CreateIndex
CREATE UNIQUE INDEX "scan_batches_batch_checksum_key" ON "scoring_svc"."scan_batches"("batch_checksum");

-- CreateIndex
CREATE UNIQUE INDEX "answer_sheets_image_checksum_key" ON "scoring_svc"."answer_sheets"("image_checksum");

-- CreateIndex
CREATE UNIQUE INDEX "answer_sheets_candidate_id_shift_id_key" ON "scoring_svc"."answer_sheets"("candidate_id", "shift_id");

-- CreateIndex
CREATE UNIQUE INDEX "review_queue_sheet_id_key" ON "scoring_svc"."review_queue"("sheet_id");

-- CreateIndex
CREATE UNIQUE INDEX "answer_keys_shift_id_version_key" ON "scoring_svc"."answer_keys"("shift_id", "version");

-- CreateIndex
CREATE UNIQUE INDEX "normalisation_runs_version_key" ON "scoring_svc"."normalisation_runs"("version");

-- CreateIndex
CREATE UNIQUE INDEX "scores_candidate_id_shift_id_key" ON "scoring_svc"."scores"("candidate_id", "shift_id");

-- CreateIndex
CREATE UNIQUE INDEX "publication_state_revision_number_key" ON "scoring_svc"."publication_state"("revision_number");

-- CreateIndex
CREATE UNIQUE INDEX "merit_list_revision_number_candidate_id_key" ON "scoring_svc"."merit_list"("revision_number", "candidate_id");

-- CreateIndex
CREATE UNIQUE INDEX "notifications_candidate_id_event_key_channel_key" ON "notif_svc"."notifications"("candidate_id", "event_key", "channel");

-- CreateIndex
CREATE UNIQUE INDEX "department_deliveries_department_id_revision_number_event_i_key" ON "notif_svc"."department_deliveries"("department_id", "revision_number", "event_id");

-- AddForeignKey
ALTER TABLE "app_svc"."payments" ADD CONSTRAINT "payments_candidate_id_fkey" FOREIGN KEY ("candidate_id") REFERENCES "app_svc"."candidates"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "app_svc"."ledger_entries" ADD CONSTRAINT "ledger_entries_candidate_id_fkey" FOREIGN KEY ("candidate_id") REFERENCES "app_svc"."candidates"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "app_svc"."objections" ADD CONSTRAINT "objections_candidate_id_fkey" FOREIGN KEY ("candidate_id") REFERENCES "app_svc"."candidates"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "alloc_svc"."centre_shift_occupancy" ADD CONSTRAINT "centre_shift_occupancy_centre_id_fkey" FOREIGN KEY ("centre_id") REFERENCES "alloc_svc"."centres"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "alloc_svc"."centre_shift_occupancy" ADD CONSTRAINT "centre_shift_occupancy_shift_id_fkey" FOREIGN KEY ("shift_id") REFERENCES "alloc_svc"."shifts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "alloc_svc"."allocations" ADD CONSTRAINT "allocations_centre_id_fkey" FOREIGN KEY ("centre_id") REFERENCES "alloc_svc"."centres"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "alloc_svc"."allocations" ADD CONSTRAINT "allocations_shift_id_fkey" FOREIGN KEY ("shift_id") REFERENCES "alloc_svc"."shifts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scoring_svc"."answer_sheets" ADD CONSTRAINT "answer_sheets_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "scoring_svc"."scan_batches"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scoring_svc"."review_queue" ADD CONSTRAINT "review_queue_sheet_id_fkey" FOREIGN KEY ("sheet_id") REFERENCES "scoring_svc"."answer_sheets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scoring_svc"."scores" ADD CONSTRAINT "scores_sheet_id_fkey" FOREIGN KEY ("sheet_id") REFERENCES "scoring_svc"."answer_sheets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notif_svc"."department_deliveries" ADD CONSTRAINT "department_deliveries_department_id_fkey" FOREIGN KEY ("department_id") REFERENCES "notif_svc"."departments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Capacity CHECK constraints (Invariant 2)
ALTER TABLE "alloc_svc"."centre_shift_occupancy"
  ADD CONSTRAINT "chk_total_capacity" CHECK ("allocated_total" >= 0 AND "allocated_total" <= "total_capacity"),
  ADD CONSTRAINT "chk_gf_capacity" CHECK ("allocated_ground_floor" >= 0 AND "allocated_ground_floor" <= "ground_floor_capacity");

-- Partial indexes for unpublished outbox polling
CREATE INDEX IF NOT EXISTS "idx_app_outbox_unpub" ON "app_svc"."outbox_events"("created_at") WHERE "published_at" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_alloc_outbox_unpub" ON "alloc_svc"."outbox_events"("created_at") WHERE "published_at" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_scoring_outbox_unpub" ON "scoring_svc"."outbox_events"("created_at") WHERE "published_at" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_notif_outbox_unpub" ON "notif_svc"."outbox_events"("created_at") WHERE "published_at" IS NULL;
