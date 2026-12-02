CREATE TABLE IF NOT EXISTS feynman_jobs (
  project_id text NOT NULL,
  wiki_id text NOT NULL REFERENCES memory_documents(id) ON DELETE CASCADE,
  wiki_sha256 text NOT NULL,
  spec_version integer NOT NULL,
  attempt integer NOT NULL DEFAULT 1,
  status text NOT NULL CHECK (status IN ('queued','started','completed','abstained','rejected','invalid','unknown','stale')),
  evidence_sha256 text,
  coverage jsonb,
  proposals jsonb,
  dispositions jsonb,
  cards jsonb,
  generation_receipt jsonb,
  review_receipt jsonb,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  PRIMARY KEY (project_id,wiki_id,wiki_sha256,spec_version,attempt)
);
CREATE INDEX IF NOT EXISTS feynman_jobs_queue ON feynman_jobs (created_at,wiki_id) WHERE status='queued';
