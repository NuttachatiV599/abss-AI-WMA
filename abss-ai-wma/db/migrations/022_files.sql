-- AWM · files an ERP drops in a shared folder: what came, what was refused and why, and who has looked at that.
-- The file itself is not kept: it stays in the folder it came from. One row per file, so the same one sent again is known.

BEGIN;
SET search_path = awm, public;

-- What a file must look like. No row: the defaults in src/file-format.ts.
CREATE TABLE file_settings (
  tenant_id     uuid PRIMARY KEY DEFAULT current_tenant() REFERENCES tenants(id),
  settings      jsonb NOT NULL
);

CREATE TABLE file_receipts (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL DEFAULT current_tenant() REFERENCES tenants(id),
  name          varchar(200) NOT NULL,
  sha256        text NOT NULL,
  size_bytes    integer NOT NULL,
  kind          varchar(12) CHECK (kind IN ('products', 'purchases', 'orders')), -- null: the name did not say
  status        varchar(10) NOT NULL CHECK (status IN ('accepted', 'rejected')),
  created       integer NOT NULL DEFAULT 0,              -- products or documents
  updated       integer NOT NULL DEFAULT 0,
  unchanged     integer NOT NULL DEFAULT 0,
  problems      jsonb NOT NULL DEFAULT '[]',             -- [{ row, text }], the first ones
  problem_count integer NOT NULL DEFAULT 0,
  sent_by       varchar(254) NOT NULL,
  received_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name, sha256),
  UNIQUE (tenant_id, id),
  CHECK ((status = 'rejected') = (problem_count > 0))
);
CREATE INDEX ON file_receipts (tenant_id, received_at DESC);
CREATE INDEX file_receipts_rejected ON file_receipts (tenant_id, received_at DESC) WHERE status = 'rejected';

-- Who has looked at a refused file. Each person has their own: one looking does not hide it from the others.
CREATE TABLE file_views (
  tenant_id     uuid NOT NULL DEFAULT current_tenant(),
  receipt_id    uuid NOT NULL,
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  seen_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (receipt_id, user_id),
  FOREIGN KEY (tenant_id, receipt_id) REFERENCES file_receipts (tenant_id, id) ON DELETE CASCADE
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['file_settings','file_receipts','file_views']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO awm_app', t);
  END LOOP;
END $$;
REVOKE DELETE ON file_settings, file_receipts FROM awm_app;

COMMIT;
