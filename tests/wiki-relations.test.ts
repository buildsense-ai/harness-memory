import fastify from 'fastify';
import { Pool, type PoolClient } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { projectXiaoba } from '../src/adapters/xiaoba.js';
import { registerBotMemory } from '../src/bot-memory.js';
import { HttpError, ref, sha256 } from '../src/contracts.js';
import { migrate } from '../src/db/migrate.js';
import { createProject } from '../src/db/projects.js';
import { snapshotEvents } from '../src/extraction/snapshot.js';
import { ingestBatch } from '../src/ingest.js';
import { enqueueWikiRelations, processWikiRelations, requeueWikiRelations } from '../src/wiki-relations.js';

const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
const bot = '365';
const otherBot = '3650';
const oldMarkdown = '# calibrator archive\n\nGenerated old Wiki prose.';
const newMarkdown = '# revised batch policy\n\nGenerated new Wiki prose.';
const oldClaim = 'The first page covers all sample batches.';
const newClaim = 'A nonempty cursor requires reading the next page.';
const headers = (uid: string) => ({ authorization: 'ApiKey test-' + uid });
const searchPath = '/v1/bot-memory/search';
const wikiPath = '/v1/bot-memory/wikis/';
const syntheticRef = (wiki_id: string, retrieval_id: string, evidence_level = 'wiki_body') => ({ wiki_id, retrieval_id, evidence_level });
type ClientLogEvent = Record<string, unknown> & { type: string };
type WikiFixture = { wikiId: string; markdown: string; episode: string };

// Envelope and ordinary event fields mirror the archived XiaoBa session logs. All content and
// identifiers are test values. The delivery event is the proposed provider-request receipt.
const transcript = (run: string, id: string, seq: number, event: ClientLogEvent, uid = bot) => ({
  entry_type: 'transcript', schema_version: 1, event_id: id, stream_id: 'log-stream-fixture', seq,
  timestamp: '2026-01-01T00:00:00.000Z', session_id: 'fixture-session', session_type: 'catscompany',
  agent_identity: { agent_id: uid, agent_body_id: 'fixture-body', trust: 'server_canonical', source: 'fixture' },
  run_id: run, event,
});
const query = (text: string, kind = 'root'): ClientLogEvent => ({ type: 'input_consumed', kind, input_ids: ['input-fixture'], text });
const response: ClientLogEvent = { type: 'assistant_message', phase: 'reply', model_call: 2, text: 'I have recorded the procedure.' };
const delivered = (wiki_refs: ReturnType<typeof syntheticRef>[], input_consumed_event_id = 'root-query', delivery = 'branch'): ClientLogEvent => ({
  type: 'wiki_memory_delivered', model_call: 2, delivery, wiki_refs, input_consumed_event_id,
});
const records = (text: string, events: [string, ClientLogEvent][] = []) => [
  ['start', { type: 'run_started' }], ['root-query', query(text)], ...events,
  ['answer', response], ['finished', { type: 'run_finished', status: 'completed' }],
] as [string, ClientLogEvent][];

beforeAll(async () => { await migrate(pool); });
afterAll(async () => { await pool.end(); });

async function newProject() {
  return (await createProject(pool, 'Wiki relation replay')).project_id;
}

async function api(project: string, options?: Parameters<typeof registerBotMemory>[4]) {
  const app = fastify();
  app.setErrorHandler((error, _request, reply) => reply.code(error instanceof HttpError ? error.statusCode : 500).send(error));
  await registerBotMemory(app, pool, project, async credential => credential.slice('ApiKey test-'.length), options);
  return app;
}

async function search(project: string, keyword: string, uid = bot, expandRelations = false, collectRelations = true) {
  const app = await api(project, { collectRelations, expandRelations });
  try {
    const res = await app.inject({ method: 'POST', url: searchPath, headers: headers(uid), payload: { keywords: [keyword] } });
    expect(res.statusCode, res.body).toBe(200);
    return res.json();
  } finally { await app.close(); }
}

async function publish(project: string, markdown: string, events: [string, ClientLogEvent][], uid = bot,
  options: { enqueue?: boolean; exclude?: string[]; rollback?: boolean } = {}): Promise<WikiFixture> {
  const source = 'bot:' + uid + ':fixture-' + ref('source');
  let offset = 0;
  const upload = events.map(([eventId, event], index) => {
    const line = Buffer.from(JSON.stringify(transcript('run-fixture', eventId, index + 1, event, uid)) + '\n');
    const record = { raw_base64: line.toString('base64'), offset };
    offset += line.length;
    return record;
  });
  const ack = await ingestBatch(pool, project, { harness: 'xiaoba', source_id: source, stream_id: 'fixture-upload', records: upload }, undefined, { uid });
  const excluded = new Set(ack.records.flatMap((row, index) => options.exclude?.includes(events[index][0]) ? row.event_refs : []));
  const frozen = (await snapshotEvents(pool, project, { source_id: source, stream_id: 'fixture-upload' }))
    .map(event => event.ref).filter(event => !excluded.has(event));
  const run = ref('run'), episode = ref('ep'), wikiId = ref('mem');
  const c = await pool.connect();
  try {
    await c.query('begin');
    await c.query(`insert into extraction_runs(id,project_id,source_id,status,input_refs) values($1,$2,$3,'completed',$4)`, [run, project, source, JSON.stringify(frozen)]);
    await c.query(`insert into episodes(id,project_id,run_id,goal,chunk_id) values($1,$2,$3,'{}','fixture')`, [episode, project, run]);
    for (const [i, eventId] of frozen.entries()) {
      await c.query('insert into episode_events(project_id,episode_id,event_id,ordinal) values($1,$2,$3,$4)', [project, episode, eventId, i]);
    }
    await c.query(`insert into memory_documents(id,project_id,run_id,thread_id,episode_id,markdown) values($1,$2,$3,'fixture',$4,$5)`, [wikiId, project, run, episode, markdown]);
    if (options.enqueue) await enqueueWikiRelations(c, project, wikiId, markdown);
    await c.query(options.rollback ? 'rollback' : 'commit');
  } catch (error) {
    await c.query('rollback');
    throw error;
  } finally { c.release(); }
  return { wikiId, markdown, episode };
}

async function jobs(project: string) {
  return (await pool.query('select * from wiki_relation_jobs where project_id=$1 order by id', [project])).rows;
}

function relation(payload: any, kind = 'corrects') {
  const { source, candidates: [target] } = payload;
  const quote = (wiki: typeof source) => ({ event_id: wiki.snippets[0].event_id, start: 0, quote: wiki.snippets[0].text });
  return {
    target_wiki_id: target.wiki_id, target_version: target.version, kind, reason: 'More pages change the full-batch count.',
    source_evidence: quote(source), target_evidence: quote(target),
    ...(kind === 'corrects' ? { correction: { conclusion: oldClaim, conditions: 'When the next-page cursor is nonempty.' } } : {}),
  };
}

it('projects only typed receipts and preserves the old synthetic observation as dialogue', () => {
  const ids = [syntheticRef(ref('mem'), ref('ret'), 'search_snippet')];
  const receipt = transcript('run-fixture', 'delivery', 3, delivered(ids));
  expect(projectXiaoba(receipt)).toMatchObject({ transcript_event_type: 'wiki_memory_delivered', events: [] });
  expect(() => projectXiaoba({ ...receipt, event: delivered(ids, '') })).toThrow('invalid XiaoBa Wiki delivery');
  const legacy = transcript('run-fixture', 'runtime', 3, {
    type: 'runtime_observation', source: 'synthetic_observation', text: JSON.stringify({ wiki_refs: ids }),
  });
  expect(projectXiaoba(legacy)).toMatchObject({ transcript_event_type: 'runtime_observation', events: [{ kind: 'message' }] });
});

it('only persists search receipts when collection is on and refuses search, open, rendered Branch text and wrong anchors', async () => {
  const project = await newProject();
  const old = await publish(project, oldMarkdown, records(oldClaim));
  const disabled = await search(project, 'calibrator', bot, false, false);
  const hit = await search(project, 'calibrator');
  expect(hit.items).toEqual(disabled.items);
  const receipts = await pool.query('select retrieval_id,results from wiki_search_receipts where project_id=$1', [project]);
  expect(receipts.rows).toEqual([{ retrieval_id: hit.retrieval_id, results: [{ wiki_id: old.wikiId, version: sha256(oldMarkdown), has_snippet: true }] }]);
  const refs = [syntheticRef(old.wikiId, hit.retrieval_id)];
  const reader = await api(project, { collectRelations: true });
  try { expect((await reader.inject({ url: wikiPath + old.wikiId, headers: headers(bot) })).statusCode).toBe(200); }
  finally { await reader.close(); }
  await publish(project, newMarkdown, records(newClaim), bot, { enqueue: true });
  await publish(project, newMarkdown, records(newClaim, [
    ['branch-result', { type: 'tool_finished', call_id: 'finish', name: 'finish_wiki_search', result: JSON.stringify({ wiki_refs: refs }) }],
    ['synthetic', { type: 'runtime_observation', source: 'synthetic_observation', text: JSON.stringify({ wiki_refs: refs }) }],
  ]), bot, { enqueue: true });
  await publish(project, newMarkdown, records(newClaim, [
    ['next-input', query('This belongs to a different normalized turn.', 'pending')],
    ['delivery', delivered(refs, 'root-query')],
  ]), bot, { enqueue: true, exclude: ['next-input'] });
  await publish(project, newMarkdown, records(newClaim, [['delivery', delivered(refs)]]), bot, { enqueue: true, exclude: ['root-query'] });
  await publish(project, newMarkdown, records(newClaim, [['delivery', delivered([syntheticRef(old.wikiId, disabled.retrieval_id)])]]), bot, { enqueue: true });
  expect(await jobs(project)).toEqual([]);
});

it('associates idempotent candidates with the exact Episode, bounds work to six and rejects cross-Bot/project hits', async () => {
  const project = await newProject(), foreignProject = await newProject();
  const others = await Promise.all(Array.from({ length: 8 }, (_, n) => publish(project, oldMarkdown + n, records(oldClaim + ' ' + n))));
  const crossBot = await publish(project, oldMarkdown, records(oldClaim), otherBot);
  const crossProject = await publish(foreignProject, oldMarkdown, records(oldClaim));
  const hit = await search(project, 'calibrator');
  const foreignBotHit = await search(project, 'calibrator', otherBot);
  const foreignProjectHit = await search(foreignProject, 'calibrator');
  const receipts = [syntheticRef(crossBot.wikiId, foreignBotHit.retrieval_id), syntheticRef(crossProject.wikiId, foreignProjectHit.retrieval_id),
    ...others.flatMap(wiki => Array(2).fill(syntheticRef(wiki.wikiId, hit.retrieval_id)))];
  const make = (delivery: string) => records(newClaim, [['receipt', delivered(receipts, 'root-query', delivery)]]);
  const rolledBack = await publish(project, newMarkdown, make('direct'), bot, { enqueue: true, rollback: true });
  const fresh = await publish(project, newMarkdown, make('direct'), bot, { enqueue: true });
  const c: PoolClient = await pool.connect();
  try { await c.query('begin'); await enqueueWikiRelations(c, project, fresh.wikiId, fresh.markdown); await c.query('commit'); }
  finally { c.release(); }
  expect(await jobs(project)).toHaveLength(1);
  expect((await jobs(project))[0]).toMatchObject({ source_wiki_id: fresh.wikiId, source_version: sha256(newMarkdown), status: 'pending' });
  expect((await jobs(project))[0].source_wiki_id).not.toEqual(rolledBack.wikiId);
  expect((await jobs(project))[0].candidates.map((item: any) => item.wiki_id)).toEqual(others.slice(0, 6).map(wiki => wiki.wikiId));
  expect((await jobs(project))[0].candidates.every((item: any) => item.delivery === 'direct' && item.query_ref.startsWith('evt_'))).toBe(true);
  const empty = vi.fn(async () => ({ relations: [] }));
  expect(await processWikiRelations(pool, { experiment: empty })).toBe(true);
  expect(empty).toHaveBeenCalledTimes(1);
  expect((await jobs(project))[0]).toMatchObject({ status: 'completed', error: null });
  expect((await pool.query('select * from wiki_relations where project_id=$1', [project])).rowCount).toBe(0);
});

async function pendingPair(extra: [string, ClientLogEvent][] = []) {
  const project = await newProject();
  const old = await publish(project, oldMarkdown, records(oldClaim));
  const hit = await search(project, 'calibrator');
  const fresh = await publish(project, newMarkdown, records(newClaim, [['receipt', delivered([syntheticRef(old.wikiId, hit.retrieval_id)])], ...extra]), bot, { enqueue: true });
  return { project, old, fresh };
}

it('serializes worker claims, stores original quotes and usage, and expands only one hop while versions and scope match', async () => {
  const { project, old, fresh } = await pendingPair([
    ['tool-start', { type: 'tool_started', call_id: 'call-1', name: 'inspect_sample', arguments: '{}' }],
    ['tool-result', { type: 'tool_finished', call_id: 'call-1', name: 'inspect_sample', result: 'next_cursor=page2' }],
  ]);
  const experiment = vi.fn(async ({ payload }, onUsage) => {
    expect(payload.source.snippets.map((snippet: any) => snippet.text)).toEqual([newClaim, 'next_cursor=page2']);
    await onUsage({ input_tokens: 45, output_tokens: 19 });
    return { relations: [relation(payload)] };
  });
  expect((await Promise.all([processWikiRelations(pool, { experiment }), processWikiRelations(pool, { experiment })])).sort()).toEqual([false, true]);
  expect(experiment).toHaveBeenCalledTimes(1);
  const { rows: [edge] } = await pool.query('select * from wiki_relations where project_id=$1', [project]);
  expect(edge).toMatchObject({ source_wiki_id: fresh.wikiId, target_wiki_id: old.wikiId, kind: 'corrects',
    source_evidence: { start: 0, end: newClaim.length, quote: newClaim }, target_evidence: { quote: oldClaim } });
  const { rows: [audit] } = await pool.query('select * from wiki_relation_attempts where job_id=$1', [edge.job_id]);
  expect(audit).toMatchObject({ attempt: 1, status: 'completed', usage: { input_tokens: 45, output_tokens: 19 } });

  const followupHit = await search(project, 'revised batch');
  const followup = await publish(project, '# second revision', records('A second correction.', [['receipt', delivered([syntheticRef(fresh.wikiId, followupHit.retrieval_id)])]]), bot, { enqueue: true });
  await processWikiRelations(pool, { experiment: async ({ payload }) => ({ relations: [relation(payload, 'continues')] }) });
  const expanded = await search(project, 'calibrator', bot, true);
  expect((await search(project, 'calibrator')).items.map((item: any) => item.wiki_id)).toEqual([old.wikiId]);
  expect(expanded.items.map((item: any) => item.wiki_id)).toEqual([old.wikiId, fresh.wikiId]);
  expect(expanded.items[1]).toMatchObject({ wiki_id: fresh.wikiId, via: { wiki_id: old.wikiId, kind: 'corrects', correction: { conclusion: oldClaim } } });
  expect(expanded.items.some((item: any) => item.wiki_id === followup.wikiId)).toBe(false);
  expect((await search(project, 'calibrator', otherBot, true)).items).toEqual([]);
  const bothSeeds = (await search(project, 'generated', bot, true)).items;
  expect(bothSeeds.filter((item: any) => !item.via).map((item: any) => item.wiki_id)).toEqual([fresh.wikiId, old.wikiId]);
  expect(bothSeeds.filter((item: any) => item.via)).toHaveLength(1);
  await pool.query('update memory_documents set markdown=markdown || $2 where id=$1', [fresh.wikiId, '\nnew version']);
  expect((await search(project, 'calibrator', bot, true)).items.map((item: any) => item.wiki_id)).toEqual([old.wikiId]);
});

it.each(['fabricated quote', 'wrong version', 'unknown id', 'generated Wiki prose', 'too many edges'])('rejects %s without materializing an edge', async problem => {
  const { project } = await pendingPair();
  expect(await processWikiRelations(pool, { experiment: async ({ payload }) => {
    const edge = relation(payload);
    switch (problem) {
      case 'fabricated quote': edge.source_evidence.quote = 'fabrication'; break;
      case 'wrong version': edge.target_version = '0'.repeat(64); break;
      case 'unknown id': edge.target_wiki_id = ref('mem'); break;
      case 'generated Wiki prose': edge.source_evidence.quote = 'Generated new Wiki prose.'; break;
      case 'too many edges': return { relations: [edge, edge, edge, edge] };
    }
    return { relations: [edge] };
  } })).toBe(true);
  expect((await jobs(project))[0]).toMatchObject({ status: 'completed', error: 'invalid_relation_result' });
  expect((await pool.query('select * from wiki_relations where project_id=$1', [project])).rowCount).toBe(0);
});

it('discards a version changed at dispatch and keeps ambiguous jobs in processing with recorded usage', async () => {
  const stale = await pendingPair();
  await processWikiRelations(pool, { experiment: async ({ payload }) => {
    await pool.query('update memory_documents set markdown=$2 where id=$1', [stale.old.wikiId, '# Version 2']);
    return { relations: [relation(payload)] };
  } });
  expect((await pool.query('select * from wiki_relations where project_id=$1', [stale.project])).rowCount).toBe(0);
  const { project, fresh } = await pendingPair();
  const ambiguous = vi.fn(async (_request, onUsage) => {
    await onUsage({ total_tokens: 99 });
    throw new Error('uncertain response');
  });
  expect(await processWikiRelations(pool, { experiment: ambiguous })).toBe(true);
  const [job] = await jobs(project);
  expect(job).toMatchObject({ status: 'processing', error: 'dispatch_outcome_unknown' });
  expect((await pool.query('select status,usage from wiki_relation_attempts where job_id=$1', [job.id])).rows).toEqual([
    { status: 'processing', usage: { total_tokens: 99 } },
  ]);
  expect(await requeueWikiRelations(pool, project, fresh.wikiId, sha256(newMarkdown))).toBe(false);
  expect(await processWikiRelations(pool, { experiment: ambiguous })).toBe(false);
  expect(ambiguous).toHaveBeenCalledTimes(1);
});

it('manually requeues a safe pre-dispatch failure and retains the earlier attempt', async () => {
  const { project, fresh } = await pendingPair();
  const localQuery = pool.query;
  const spy = vi.spyOn(pool, 'query').mockImplementation((...args: any[]) => {
    if (typeof args[0] === 'string' && args[0].includes('wiki_excerpt')) return Promise.reject(new Error('fixture database read failure'));
    return Reflect.apply(localQuery, pool, args);
  });
  const experiment = vi.fn(async () => ({ relations: [] }));
  try { await expect(processWikiRelations(pool, { experiment })).rejects.toThrow('fixture database read failure'); }
  finally { spy.mockRestore(); }
  const [job] = await jobs(project);
  expect(job).toMatchObject({ status: 'failed', error: 'comparison_input_unavailable' });
  expect(experiment).not.toHaveBeenCalled();
  expect(await requeueWikiRelations(pool, project, fresh.wikiId, sha256(newMarkdown))).toBe(true);
  expect(await processWikiRelations(pool, { experiment })).toBe(true);
  expect((await pool.query('select attempt,status from wiki_relation_attempts where job_id=$1 order by attempt', [job.id])).rows).toEqual([
    { attempt: 1, status: 'failed' }, { attempt: 2, status: 'completed' },
  ]);
});

it('only hands authorized Wiki bytes to the optional card reader', async () => {
  const project = await newProject();
  const wiki = await publish(project, oldMarkdown, records(oldClaim));
  const readCards = vi.fn(async () => [{ ref: 'demo' }]);
  const app = await api(project, { readCards });
  try {
    const denied = await app.inject({ url: wikiPath + wiki.wikiId, headers: headers(otherBot) });
    expect(denied.statusCode).toBe(404);
    expect(readCards).not.toHaveBeenCalled();
    const allowed = await app.inject({ url: wikiPath + wiki.wikiId, headers: headers(bot) });
    expect(allowed.json()).toEqual({ wiki_id: wiki.wikiId, markdown: expect.stringContaining(oldMarkdown), source_refs: [wiki.episode], feynman_cards: [{ ref: 'demo' }] });
    expect(readCards).toHaveBeenCalledWith(project, wiki.wikiId, oldMarkdown);
  } finally { await app.close(); }
});

it('abstains on topic-only similarity and keeps the 30-item keyword budget', async () => {
  const { project, old, fresh } = await pendingPair();
  const similar = await publish(project, '# calibrator spare parts', records('The calibrator arrived with two spare cables.'), bot);
  const match = await search(project, 'calibrator spare parts');
  const unrelated = await publish(project, '# calibrator delivery label', records('Read the label for the calibrator delivery.', [
    ['receipt', delivered([syntheticRef(similar.wikiId, match.retrieval_id)])],
  ]), bot, { enqueue: true });
  await processWikiRelations(pool, { experiment: async ({ payload }) => ({ relations: [relation(payload)] }) });
  await processWikiRelations(pool, { experiment: async ({ payload }) => {
    expect((payload as any).source.wiki_id).toBe(unrelated.wikiId);
    return { relations: [] };
  } });
  const ids = (await pool.query('select source_wiki_id,target_wiki_id from wiki_relations where project_id=$1', [project])).rows;
  expect(ids).toEqual([{ source_wiki_id: fresh.wikiId, target_wiki_id: old.wikiId }]);
  for (let index = 0; index < 30; index++) {
    await publish(project, `# inventory ${index}\n\ncalibrator`, records('Inventory record.'), bot);
  }
  const baseline = await search(project, 'calibrator', bot, false, false);
  const expanded = await search(project, 'calibrator', bot, true, false);
  expect(baseline.items).toHaveLength(30);
  expect(baseline.items.map((item: any) => item.wiki_id)).toContain(old.wikiId);
  expect(expanded.items).toEqual(baseline.items);
  expect(expanded.has_more).toBe(true);
});
