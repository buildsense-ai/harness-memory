CREATE TABLE IF NOT EXISTS wiki_search_receipts (
  project_id text NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  retrieval_id text NOT NULL,
  bot_uid text NOT NULL,
  results jsonb NOT NULL CHECK (jsonb_typeof(results) = 'array' AND jsonb_array_length(results) <= 30),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (project_id, retrieval_id)
);

CREATE TABLE IF NOT EXISTS wiki_relation_jobs (
  id bigserial PRIMARY KEY,
  project_id text NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  source_wiki_id text NOT NULL REFERENCES memory_documents(id) ON DELETE CASCADE,
  source_version text NOT NULL CHECK (source_version ~ '^[0-9a-f]{64}$'),
  bot_uid text NOT NULL,
  candidates jsonb NOT NULL CHECK (jsonb_typeof(candidates) = 'array' AND jsonb_array_length(candidates) BETWEEN 1 AND 6),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'completed', 'failed')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
  error text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (project_id, source_wiki_id, source_version)
);
CREATE INDEX IF NOT EXISTS wiki_relation_jobs_pending ON wiki_relation_jobs(created_at, id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS wiki_relation_jobs_pending_bot ON wiki_relation_jobs(project_id, bot_uid) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS wiki_relation_attempts (
  job_id bigint NOT NULL REFERENCES wiki_relation_jobs(id) ON DELETE CASCADE,
  attempt integer NOT NULL,
  status text NOT NULL CHECK (status IN ('processing', 'completed', 'failed')),
  usage jsonb,
  error text,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  PRIMARY KEY (job_id, attempt)
);

CREATE TABLE IF NOT EXISTS wiki_relations (
  job_id bigint NOT NULL REFERENCES wiki_relation_jobs(id) ON DELETE CASCADE,
  project_id text NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  source_wiki_id text NOT NULL REFERENCES memory_documents(id) ON DELETE CASCADE,
  source_version text NOT NULL CHECK (source_version ~ '^[0-9a-f]{64}$'),
  target_wiki_id text NOT NULL REFERENCES memory_documents(id) ON DELETE CASCADE,
  target_version text NOT NULL CHECK (target_version ~ '^[0-9a-f]{64}$'),
  kind text NOT NULL CHECK (kind IN ('supplements', 'corrects', 'continues')),
  reason text NOT NULL,
  correction jsonb CHECK ((kind = 'corrects') = (correction IS NOT NULL)),
  source_evidence jsonb NOT NULL,
  target_evidence jsonb NOT NULL,
  CHECK (source_wiki_id <> target_wiki_id),
  PRIMARY KEY (project_id, source_wiki_id, source_version, target_wiki_id, target_version)
);
CREATE INDEX IF NOT EXISTS wiki_relations_target ON wiki_relations(project_id, target_wiki_id, target_version);
