import { searchMemories } from "./memories.js";
import { MemoryRunner } from "./extraction/memory-runner.js";
import { processFeynman, queueFeynmanReplay, readFeynmanCards } from './extraction/feynman.js';
import { processWikiRelations } from './wiki-relations.js';
import { IngestionPlanner } from './ingestion-planner.js';
import { registerManifest } from './ingestion/manifests.js';
import { isObject } from './extraction/output.js';
import { ingestFragment } from './record-fragments.js';
import { registerBotIngestion } from './bot-ingestion.js';
import { identifyCatsCompanyBot, registerBotMemory, type IdentifyBot } from './bot-memory.js';
import { registerCatscoMemory } from './catsco-memory.js';
import type { PipelineConfig } from './extraction/memory-runner.js';
import Fastify from "fastify";
import type { Pool } from "pg";
import { assert } from "./contracts.js";
import { authenticateIdentity } from "./db/projects.js";
import { ingestBatch } from "./ingest.js";
import { readReference, readRaw } from "./read.js";
import { ExtractionRunner } from "./extraction/runner.js";
import type { ChatModel } from "./extraction/model.js";
import { searchEpisodes } from "./search.js";
import {
  listWorkbenchStreams,
  listWorkbenchSessions,
  listWorkbenchRuns,
  getWorkbenchGraph,
  getWorkbenchRunEvents,
  getMemoryDocument,
  listWorkbenchFilters,
} from "./workbench.js";
import { WORKBENCH_HTML, WORKBENCH_CSS, WORKBENCH_OVERRIDES_CSS, WORKBENCH_JS } from "./workbench-ui.js";
export async function buildApp({
  pool,
  model,
  budget = 65536,
  pipeline,
  experiments = {},
  botUploadProject = 'prj_bot_uploads',
  identifyBot = identifyCatsCompanyBot,
  catscoRead,
}: {
  pool: Pool;
  model?: ChatModel;
  budget?: number;
  pipeline?: Partial<PipelineConfig>;
  experiments?: { review?: boolean; feynman?: boolean; readCards?: boolean; collectRelations?: boolean; expandRelations?: boolean };
  botUploadProject?: string;
  catscoRead?: { token: string };
  identifyBot?: IdentifyBot;
}) {
  const app = Fastify({ bodyLimit: 4 * 1024 * 1024, logger: false });
  app.get("/workbench", async (_request, reply) => reply.type("text/html; charset=utf-8").send(WORKBENCH_HTML));
  app.get("/workbench.css", async (_request, reply) => reply.type("text/css; charset=utf-8").send(WORKBENCH_CSS));
  app.get("/workbench-overrides.css", async (_request, reply) => reply.type("text/css; charset=utf-8").send(WORKBENCH_OVERRIDES_CSS));
  app.get("/workbench.js", async (_request, reply) => reply.type("text/javascript; charset=utf-8").send(WORKBENCH_JS));
  const runner = new ExtractionRunner(pool, model, budget);
  const memory = new MemoryRunner(pool, model, pipeline, undefined, experiments);
  const planner = new IngestionPlanner(pool, memory, model);
  let timer: ReturnType<typeof setInterval> | undefined;
  const active = new Map<() => Promise<boolean>, Promise<void>>();
  app.addHook('onReady', async () => {
    await memory.initialize();
    planner.start();
    if (model?.experiment) {
      const workers: (() => Promise<boolean>)[] = [];
      if (experiments.feynman) workers.push(() => processFeynman(pool, model));
      if (experiments.collectRelations) workers.push(() => processWikiRelations(pool, model));
      if (workers.length) {
        timer = setInterval(() => {
          for (const worker of workers) {
            if (active.has(worker)) continue;
            active.set(worker, worker().then(() => {}).catch(error => {
              app.log.error(error, 'Memory experiment worker failed');
            }).finally(() => { active.delete(worker); }));
          }
        }, 1000);
        timer.unref();
      }
    }
  });
  app.addHook('onClose', async () => {
    if (timer) clearInterval(timer);
    await Promise.all(active.values());
    await planner.close();
    await memory.close();
    await runner.wait();
  });
  app.setErrorHandler((error, _request, reply) => {
    const e = error as Error & { statusCode?: number };
    const status = e.statusCode ?? 500;
    reply
      .code(status)
      .send({ error: status < 500 ? e.message : "internal server error" });
  });
  app.get("/healthz", async () => {
    await pool.query("select 1");
    return { ok: true };
  });
  await registerBotIngestion(app, pool, botUploadProject);
  await registerBotMemory(app, pool, botUploadProject, identifyBot, {
    collectRelations: experiments.collectRelations,
    expandRelations: experiments.expandRelations,
    readCards: experiments.readCards ? (project, id, markdown) => readFeynmanCards(pool, project, id, markdown) : undefined,
  });
  if (catscoRead?.token) registerCatscoMemory(app, pool, botUploadProject, catscoRead.token);
  await app.register(
    async (api) => {
      api.decorateRequest("projectId", "");
      api.decorateRequest("uploadKeyId", "");
      api.addHook("onRequest", async (request) => {
        const a = request.headers.authorization;
        assert(
          typeof a === "string" && a.startsWith("Bearer "),
          "project key required",
          401,
        );
        const identity = await authenticateIdentity(pool, a.slice(7));
        (request as any).projectId = identity.project_id;
        (request as any).uploadKeyId = identity.upload_key_id;
      });
      const checkDataset = (body: unknown) => {
        assert(isObject(body), 'invalid upload');
        const dataset = process.env.MEMORY_DATASET_ID;
        if (dataset) assert(body.dataset_id === dataset, 'memory dataset mismatch; uploader must use current dataset', 409);
      };
      api.post('/ingest/manifests', async r => {
        checkDataset(r.body);
        return registerManifest(pool, (r as any).projectId, r.body);
      });
      api.get('/ingest/status', async r => {
        const p = (r as any).projectId;
        return {
          dataset_id: process.env.MEMORY_DATASET_ID ?? null,
          manifests: (await pool.query('select status,count(*)::int count from ingestion_manifests where project_id=$1 group by status', [p])).rows,
          episodes: (await pool.query('select status,error,count(*)::int count from ingestion_episodes where project_id=$1 group by status,error', [p])).rows,
          stages: (await pool.query('select status,count(*)::int count from memory_tasks where project_id=$1 group by status', [p])).rows,
          runs: (await pool.query('select status,count(*)::int count from extraction_runs where project_id=$1 group by status', [p])).rows,
          wiki_count: (await pool.query('select count(*)::int count from memory_documents where project_id=$1', [p])).rows[0].count,
        };
      });
      api.post('/ingest/batches', async r => {
        checkDataset(r.body);
        return ingestBatch(pool, (r as any).projectId, r.body as any, (r as any).uploadKeyId);
      });
      api.post('/ingest/fragments', async r => {
        checkDataset(r.body);
        return ingestFragment(pool, (r as any).projectId, r.body, (r as any).uploadKeyId);
      });
      api.post("/ingest/complete", async (r) => {
        checkDataset(r.body);
        const request = r.body as any;
        assert(request && Number.isSafeInteger(request.end_offset) && request.end_offset > 0, "complete requires an acknowledged end_offset");
        return memory.enqueue((r as any).projectId, request);
      });
      api.post("/memories/search", async (r) => searchMemories(pool, (r as any).projectId, r.body as any));
      api.get("/workbench/streams", async (r) => listWorkbenchStreams(pool, (r as any).projectId, r.query as any));
      api.get("/workbench/filters", async (r) => listWorkbenchFilters(pool, (r as any).projectId, r.query as any));
      api.get("/workbench/sessions", async (r) => listWorkbenchSessions(pool, (r as any).projectId, r.query as any));
      api.get("/workbench/runs", async (r) => listWorkbenchRuns(pool, (r as any).projectId, r.query as any));
      api.get("/workbench/runs/:id/graph", async (r) => getWorkbenchGraph(pool, (r as any).projectId, (r.params as any).id, r.query as any));
      api.get("/workbench/runs/:id/events", async (r) => getWorkbenchRunEvents(pool, (r as any).projectId, (r.params as any).id, r.query as any));
      api.get("/memories/:id", async (r) => getMemoryDocument(pool, (r as any).projectId, (r.params as any).id));
      if (experiments.readCards) api.get<{ Params: { id: string } }>('/memories/:id/feynman', async r => {
        const project = (r as any).projectId;
        await getMemoryDocument(pool, project, r.params.id);
        return { wiki_id: r.params.id, feynman_cards: await readFeynmanCards(pool, project, r.params.id) };
      });
      if (experiments.feynman) api.post<{ Params: { id: string } }>('/memories/:id/feynman/replay', async r =>
        queueFeynmanReplay(pool, (r as any).projectId, r.params.id));
      api.post("/read", async (r) =>
        readReference(pool, (r as any).projectId, r.body as any),
      );
      api.post("/extractions", async (r) =>
        model?.memory ? memory.enqueue((r as any).projectId, r.body as any) : runner.start((r as any).projectId, r.body as any),
      );
      api.get<{ Params: { id: string } }>("/extractions/:id", async (r) =>
        runner.get((r as any).projectId, r.params.id),
      );
      api.post<{ Params: { id: string } }>('/extractions/:id/retry', async r => memory.retry((r as any).projectId, r.params.id));
      api.post("/episodes/search", async (r) =>
        searchEpisodes(pool, (r as any).projectId, r.body as any),
      );
      api.get<{ Params: { ref: string } }>("/raw/:ref", async (r, reply) => {
        const data = await readRaw(pool, (r as any).projectId, r.params.ref);
        return reply
          .type("application/octet-stream")
          .header("x-content-sha256", data.sha256)
          .header("x-source-path", data.origin?.path ?? "")
          .header("x-source-offset", data.origin ? String(data.origin.offset) : "")
          .send(data.bytes);
      });
    },
    { prefix: "/v1" },
  );
  return app;
}
