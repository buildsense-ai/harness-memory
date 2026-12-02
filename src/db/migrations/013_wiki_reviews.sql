CREATE TABLE IF NOT EXISTS wiki_reviews (
  project_id text NOT NULL,
  task_id text NOT NULL REFERENCES memory_tasks(id) ON DELETE CASCADE,
  content_sha256 text NOT NULL,
  markdown text NOT NULL,
  markdown_units integer NOT NULL,
  unit_method text NOT NULL,
  evidence_sha256 text NOT NULL,
  coverage jsonb NOT NULL,
  generation_receipts jsonb NOT NULL,
  review_receipt jsonb,
  status text NOT NULL CHECK (status IN ('started','passed','issues','insufficient','unknown')),
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  PRIMARY KEY (project_id, task_id)
);

ALTER TABLE wiki_reviews ADD COLUMN IF NOT EXISTS prompt_version text NOT NULL DEFAULT 'v1';
ALTER TABLE memory_documents ADD COLUMN IF NOT EXISTS generation_metrics jsonb;
