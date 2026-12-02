import type { Pool } from "pg";
import { readFile } from "node:fs/promises";
export async function migrate(pool: Pool) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("select pg_advisory_xact_lock(846016)");
    await c.query(await readFile("src/db/migrations/001_initial.sql", "utf8"));
    await c.query(await readFile("src/db/migrations/002_task_threads.sql", "utf8"));
    await c.query(await readFile("src/db/migrations/003_memory_documents.sql", "utf8"));
    await c.query(await readFile("src/db/migrations/004_workbench.sql", "utf8"));
    await c.query(await readFile("src/db/migrations/005_project_keys.sql", "utf8"));
    await c.query(await readFile("src/db/migrations/006_upload_key_attribution.sql", "utf8"));
    await c.query(await readFile("src/db/migrations/007_workbench_catalog.sql", "utf8"));
    await c.query(await readFile("src/db/migrations/008_stage_pipeline.sql", "utf8"));
    await c.query(await readFile("src/db/migrations/009_manifest_progress.sql", "utf8"));
    await c.query(await readFile("src/db/migrations/010_record_fragments.sql", "utf8"));
    await c.query(await readFile("src/db/migrations/011_episode_indexes.sql", "utf8"));
    await c.query(await readFile("src/db/migrations/012_ingestion_bots.sql", "utf8"));
    await c.query(await readFile("src/db/migrations/013_wiki_reviews.sql", "utf8"));
    await c.query(await readFile("src/db/migrations/014_feynman_jobs.sql", "utf8"));
    await c.query(await readFile("src/db/migrations/015_wiki_relations.sql", "utf8"));
    await c.query("DROP INDEX IF EXISTS ingestion_episodes_read_run");
    await c.query("COMMIT");
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }
}
