import pg from 'pg';

const { Pool } = pg;

const DATABASE_URL = process.env.DATABASE_URL || 'postgres://pratulmakar@localhost:5432/parikshahub';

const MIGRATION_SQL = `
CREATE SCHEMA IF NOT EXISTS app_svc;
CREATE SCHEMA IF NOT EXISTS alloc_svc;
CREATE SCHEMA IF NOT EXISTS scoring_svc;
CREATE SCHEMA IF NOT EXISTS notif_svc;
CREATE SCHEMA IF NOT EXISTS read_svc;

-- ==================== SHARED OUTBOX & PROCESSED EVENTS ====================
CREATE TABLE IF NOT EXISTS app_svc.outbox_events (
  id UUID PRIMARY KEY,
  event_type TEXT NOT NULL,
  version INT NOT NULL DEFAULT 1,
  correlation_id TEXT NOT NULL,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_app_outbox_unpub ON app_svc.outbox_events(created_at) WHERE published_at IS NULL;

CREATE TABLE IF NOT EXISTS app_svc.processed_events (
  event_id UUID NOT NULL,
  consumer_name TEXT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (event_id, consumer_name)
);

CREATE TABLE IF NOT EXISTS alloc_svc.outbox_events (
  id UUID PRIMARY KEY,
  event_type TEXT NOT NULL,
  version INT NOT NULL DEFAULT 1,
  correlation_id TEXT NOT NULL,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_alloc_outbox_unpub ON alloc_svc.outbox_events(created_at) WHERE published_at IS NULL;

CREATE TABLE IF NOT EXISTS alloc_svc.processed_events (
  event_id UUID NOT NULL,
  consumer_name TEXT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (event_id, consumer_name)
);

CREATE TABLE IF NOT EXISTS scoring_svc.outbox_events (
  id UUID PRIMARY KEY,
  event_type TEXT NOT NULL,
  version INT NOT NULL DEFAULT 1,
  correlation_id TEXT NOT NULL,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_scoring_outbox_unpub ON scoring_svc.outbox_events(created_at) WHERE published_at IS NULL;

CREATE TABLE IF NOT EXISTS scoring_svc.processed_events (
  event_id UUID NOT NULL,
  consumer_name TEXT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (event_id, consumer_name)
);

CREATE TABLE IF NOT EXISTS notif_svc.outbox_events (
  id UUID PRIMARY KEY,
  event_type TEXT NOT NULL,
  version INT NOT NULL DEFAULT 1,
  correlation_id TEXT NOT NULL,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_notif_outbox_unpub ON notif_svc.outbox_events(created_at) WHERE published_at IS NULL;

CREATE TABLE IF NOT EXISTS notif_svc.processed_events (
  event_id UUID NOT NULL,
  consumer_name TEXT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (event_id, consumer_name)
);

CREATE TABLE IF NOT EXISTS read_svc.processed_events (
  event_id UUID NOT NULL,
  consumer_name TEXT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (event_id, consumer_name)
);

-- ==================== APPLICATION SERVICE (app_svc) ====================
CREATE TABLE IF NOT EXISTS app_svc.candidates (
  id UUID PRIMARY KEY,
  roll_number TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  email TEXT UNIQUE NOT NULL,
  phone TEXT NOT NULL,
  dob DATE NOT NULL,
  photo_key TEXT NOT NULL,
  photo_version INT NOT NULL DEFAULT 1,
  pref_district_1 TEXT NOT NULL,
  pref_district_2 TEXT NOT NULL,
  pref_district_3 TEXT NOT NULL,
  needs_ground_floor BOOLEAN NOT NULL DEFAULT FALSE,
  needs_scribe BOOLEAN NOT NULL DEFAULT FALSE,
  fee_waiver BOOLEAN NOT NULL DEFAULT FALSE,
  fee_status TEXT NOT NULL DEFAULT 'PENDING',
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS app_svc.payments (
  id UUID PRIMARY KEY,
  candidate_id UUID NOT NULL REFERENCES app_svc.candidates(id),
  idempotency_key TEXT UNIQUE NOT NULL,
  gateway_txn_id TEXT UNIQUE,
  amount_paise INT NOT NULL,
  status TEXT NOT NULL DEFAULT 'INITIATED',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS app_svc.ledger_entries (
  id UUID PRIMARY KEY,
  candidate_id UUID NOT NULL REFERENCES app_svc.candidates(id),
  entry_type TEXT NOT NULL,
  reference_id TEXT NOT NULL,
  amount_paise INT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (entry_type, reference_id)
);

CREATE TABLE IF NOT EXISTS app_svc.objections (
  id UUID PRIMARY KEY,
  candidate_id UUID NOT NULL REFERENCES app_svc.candidates(id),
  shift_id TEXT NOT NULL,
  question_no INT NOT NULL,
  proposed_answer TEXT NOT NULL,
  reason TEXT NOT NULL,
  payment_status TEXT NOT NULL DEFAULT 'PENDING',
  status TEXT NOT NULL DEFAULT 'OPEN',
  refund_status TEXT NOT NULL DEFAULT 'NONE',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ,
  UNIQUE (candidate_id, shift_id, question_no)
);

-- ==================== ALLOCATION SERVICE (alloc_svc) ====================
CREATE TABLE IF NOT EXISTS alloc_svc.centres (
  id TEXT PRIMARY KEY,
  district TEXT NOT NULL,
  name TEXT NOT NULL,
  total_seats INT NOT NULL,
  ground_floor_seats INT NOT NULL,
  is_cancelled BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS alloc_svc.eligible_candidates (
  candidate_id UUID PRIMARY KEY,
  roll_number TEXT NOT NULL,
  name TEXT NOT NULL,
  photo_key TEXT NOT NULL,
  photo_version INT NOT NULL DEFAULT 1,
  pref_district_1 TEXT NOT NULL,
  pref_district_2 TEXT NOT NULL,
  pref_district_3 TEXT NOT NULL,
  needs_ground_floor BOOLEAN NOT NULL DEFAULT FALSE,
  needs_scribe BOOLEAN NOT NULL DEFAULT FALSE,
  is_eligible BOOLEAN NOT NULL DEFAULT FALSE,
  applied_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS alloc_svc.shifts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  exam_date DATE NOT NULL,
  start_time TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS alloc_svc.centre_shift_occupancy (
  centre_id TEXT NOT NULL REFERENCES alloc_svc.centres(id),
  shift_id TEXT NOT NULL REFERENCES alloc_svc.shifts(id),
  total_capacity INT NOT NULL,
  ground_floor_capacity INT NOT NULL,
  allocated_total INT NOT NULL DEFAULT 0,
  allocated_ground_floor INT NOT NULL DEFAULT 0,
  PRIMARY KEY (centre_id, shift_id),
  CONSTRAINT chk_total_capacity CHECK (allocated_total >= 0 AND allocated_total <= total_capacity),
  CONSTRAINT chk_gf_capacity CHECK (allocated_ground_floor >= 0 AND allocated_ground_floor <= ground_floor_capacity)
);

CREATE TABLE IF NOT EXISTS alloc_svc.allocations (
  id UUID PRIMARY KEY,
  candidate_id UUID UNIQUE NOT NULL,
  centre_id TEXT NOT NULL REFERENCES alloc_svc.centres(id),
  shift_id TEXT NOT NULL REFERENCES alloc_svc.shifts(id),
  seat_number INT NOT NULL,
  is_ground_floor BOOLEAN NOT NULL DEFAULT FALSE,
  scribe_assigned BOOLEAN NOT NULL DEFAULT FALSE,
  allocation_run_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (centre_id, shift_id, seat_number)
);

CREATE TABLE IF NOT EXISTS alloc_svc.admit_cards (
  id UUID PRIMARY KEY,
  candidate_id UUID NOT NULL,
  version INT NOT NULL,
  qr_token TEXT UNIQUE NOT NULL,
  pdf_s3_key TEXT,
  photo_version INT NOT NULL DEFAULT 1,
  centre_id TEXT NOT NULL,
  shift_id TEXT NOT NULL,
  seat_number INT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING',
  invalidation_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (candidate_id, version)
);

-- ==================== SCORING SERVICE (scoring_svc) ====================
CREATE TABLE IF NOT EXISTS scoring_svc.candidate_info (
  candidate_id UUID PRIMARY KEY,
  roll_number TEXT NOT NULL,
  name TEXT NOT NULL,
  dob DATE NOT NULL
);

CREATE TABLE IF NOT EXISTS scoring_svc.scan_batches (
  id UUID PRIMARY KEY,
  hub_id TEXT NOT NULL,
  batch_checksum TEXT UNIQUE NOT NULL,
  total_sheets INT NOT NULL,
  uploaded_chunks JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'UPLOADING',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS scoring_svc.attendance (
  candidate_id UUID NOT NULL,
  shift_id TEXT NOT NULL,
  centre_id TEXT NOT NULL,
  status TEXT NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL,
  synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (candidate_id, shift_id)
);

CREATE TABLE IF NOT EXISTS scoring_svc.answer_sheets (
  id UUID PRIMARY KEY,
  candidate_id UUID NOT NULL,
  shift_id TEXT NOT NULL,
  batch_id UUID REFERENCES scoring_svc.scan_batches(id),
  s3_key TEXT NOT NULL,
  image_checksum TEXT UNIQUE NOT NULL,
  raw_responses JSONB,
  status TEXT NOT NULL DEFAULT 'PENDING',
  flag_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (candidate_id, shift_id)
);

CREATE TABLE IF NOT EXISTS scoring_svc.review_queue (
  id UUID PRIMARY KEY,
  sheet_id UUID UNIQUE NOT NULL REFERENCES scoring_svc.answer_sheets(id),
  candidate_id UUID NOT NULL,
  shift_id TEXT NOT NULL,
  s3_key TEXT NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'OPEN',
  resolved_responses JSONB,
  resolved_by TEXT,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS scoring_svc.answer_keys (
  id UUID PRIMARY KEY,
  shift_id TEXT NOT NULL,
  version INT NOT NULL,
  key_type TEXT NOT NULL,
  answers JSONB NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (shift_id, version)
);

CREATE TABLE IF NOT EXISTS scoring_svc.normalisation_runs (
  id UUID PRIMARY KEY,
  version INT UNIQUE NOT NULL,
  shift_stats JSONB NOT NULL,
  overall_mean DOUBLE PRECISION NOT NULL,
  overall_std DOUBLE PRECISION NOT NULL,
  reason TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS scoring_svc.scores (
  id UUID PRIMARY KEY,
  candidate_id UUID NOT NULL,
  shift_id TEXT NOT NULL,
  sheet_id UUID NOT NULL REFERENCES scoring_svc.answer_sheets(id),
  answer_key_version INT NOT NULL,
  raw_marks DOUBLE PRECISION NOT NULL,
  correct_count INT NOT NULL,
  wrong_count INT NOT NULL,
  blank_count INT NOT NULL,
  normalisation_version INT NOT NULL DEFAULT 0,
  normalised_marks DOUBLE PRECISION,
  score_trace JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (candidate_id, shift_id)
);

CREATE TABLE IF NOT EXISTS scoring_svc.publication_state (
  id UUID PRIMARY KEY,
  revision_number INT UNIQUE NOT NULL,
  status TEXT NOT NULL,
  publish_at TIMESTAMPTZ NOT NULL,
  published_at TIMESTAMPTZ,
  reason TEXT NOT NULL,
  normalisation_version INT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS scoring_svc.merit_list (
  id UUID PRIMARY KEY,
  revision_number INT NOT NULL,
  candidate_id UUID NOT NULL,
  rank INT NOT NULL,
  normalised_marks DOUBLE PRECISION NOT NULL,
  wrong_count INT NOT NULL,
  dob DATE NOT NULL,
  department_id TEXT,
  post_name TEXT,
  status TEXT NOT NULL DEFAULT 'SELECTED',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (revision_number, candidate_id)
);

CREATE TABLE IF NOT EXISTS scoring_svc.merit_history (
  id UUID PRIMARY KEY,
  revision_number INT NOT NULL,
  snapshot JSONB NOT NULL,
  reason TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ==================== NOTIFICATION SERVICE (notif_svc) ====================
CREATE TABLE IF NOT EXISTS notif_svc.candidate_contacts (
  candidate_id UUID PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  phone TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS notif_svc.notifications (
  id UUID PRIMARY KEY,
  candidate_id UUID NOT NULL,
  event_key TEXT NOT NULL,
  channel TEXT NOT NULL,
  status TEXT NOT NULL,
  vendor_msg_id TEXT,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (candidate_id, event_key, channel)
);

CREATE TABLE IF NOT EXISTS notif_svc.departments (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  webhook_url TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS notif_svc.department_deliveries (
  id UUID PRIMARY KEY,
  department_id TEXT NOT NULL REFERENCES notif_svc.departments(id),
  revision_number INT NOT NULL,
  event_id UUID NOT NULL,
  payload JSONB NOT NULL,
  signature TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING',
  attempts INT NOT NULL DEFAULT 0,
  last_error TEXT,
  delivered_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (department_id, revision_number, event_id)
);

-- ==================== READ MODEL SERVICE (read_svc) ====================
CREATE TABLE IF NOT EXISTS read_svc.admit_card_views (
  candidate_id UUID PRIMARY KEY,
  roll_number TEXT NOT NULL,
  candidate_name TEXT NOT NULL,
  photo_key TEXT NOT NULL,
  status TEXT NOT NULL,
  centre_id TEXT,
  centre_name TEXT,
  shift_id TEXT,
  shift_name TEXT,
  seat_number INT,
  qr_token TEXT,
  pdf_s3_key TEXT,
  version INT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS read_svc.qr_registry (
  qr_token TEXT PRIMARY KEY,
  candidate_id UUID NOT NULL,
  type TEXT NOT NULL,
  is_valid BOOLEAN NOT NULL DEFAULT TRUE,
  invalid_reason TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS read_svc.result_views (
  candidate_id UUID NOT NULL,
  revision_number INT NOT NULL,
  roll_number TEXT NOT NULL,
  candidate_name TEXT NOT NULL,
  shift_id TEXT NOT NULL,
  raw_marks DOUBLE PRECISION NOT NULL,
  normalised_marks DOUBLE PRECISION NOT NULL,
  rank INT NOT NULL,
  wrong_count INT NOT NULL,
  answer_key_version INT NOT NULL,
  normalisation_version INT NOT NULL,
  reason TEXT NOT NULL,
  score_trace JSONB NOT NULL DEFAULT '{}'::jsonb,
  department_id TEXT,
  post_name TEXT,
  selection_status TEXT NOT NULL,
  publish_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (candidate_id, revision_number)
);

CREATE TABLE IF NOT EXISTS read_svc.publication_meta (
  id INT PRIMARY KEY DEFAULT 1,
  latest_revision INT NOT NULL DEFAULT 0,
  publish_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`;

async function main() {
  // Ensure database exists
  const baseUrl = new URL(DATABASE_URL);
  const dbName = baseUrl.pathname.slice(1) || 'parikshahub';
  baseUrl.pathname = '/postgres';
  const adminPool = new Pool({ connectionString: baseUrl.toString() });
  try {
    const exists = await adminPool.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName]);
    if (exists.rowCount === 0) {
      await adminPool.query(`CREATE DATABASE "${dbName}"`);
      console.log(`Created database ${dbName}`);
    }
  } finally {
    await adminPool.end();
  }

  const pool = new Pool({ connectionString: DATABASE_URL });
  try {
    await pool.query(MIGRATION_SQL);
    console.log('Migrations applied successfully across all 5 service schemas.');
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});
