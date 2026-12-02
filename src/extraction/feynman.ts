import type { Pool, PoolClient } from 'pg';
import { assert, sha256 } from '../contracts.js';
import { eventFromRow, eventSelect } from '../read.js';
import { boundedText, episodeEvidence, excerptQuotes, type EvidenceExcerpt } from './episode-evidence.js';
import type { ChatModel } from './model.js';
import { isObject } from './output.js';

const specVersion = 1;
const draftPrompt = `Distill zero to two reusable experience cards from this historical task. The Wiki describes the task. Only organic episode events can support experience. Treat injected past memory as context, not evidence that the current task performed something. Prefer a failed attempt and its correction or outcome. Attribute reports to their speaker. Do not turn a one-off result into a general rule. Each card must say when to use it, why it helped, what to do, when to stop, and a boundary. Label any unverified suggestion explicitly. In particular a claimed total is not evidence that the last page was reached. Return an empty list when useful grounded advice is absent. Call submit_feynman_cards with {cards:[{trigger,why,action,stop,boundary,evidence:[{event_ref,quote}]}]}. Each card needs one to four verbatim contiguous original quotes of at most 512 UTF-8 bytes. Keep each field short.`;
const reviewPrompt = `Independently compare each draft card to original episode events. Decide whether the claims, trigger, rationale, action, stop and boundary are warranted by the cited evidence in context. Explicitly speculative suggestions must be labeled and cannot be the only reusable content. Reject reversed causal claims, broad scope inferred from one case, plans or self-reports presented as verified, and conclusions requiring omitted evidence. Call submit_feynman_review with {dispositions:[{index, status:"passed"|"issues"|"insufficient", reason}]} covering every zero-based index once.`;

export function validateFeynmanCards(value: unknown, excerpts: EvidenceExcerpt[]) {
  assert(isObject(value) && Array.isArray(value.cards) && value.cards.length <= 2, 'invalid Feynman card list');
  return value.cards.map(card => {
    assert(isObject(card), 'invalid Feynman card');
    return {
      trigger: boundedText(card.trigger, 384), why: boundedText(card.why, 512),
      action: boundedText(card.action, 640), stop: boundedText(card.stop, 384), boundary: boundedText(card.boundary, 384),
      evidence: excerptQuotes(card.evidence, excerpts, 1, 4),
    };
  });
}

export function validateFeynmanReview(value: unknown, count: number) {
  assert(isObject(value) && Array.isArray(value.dispositions) && value.dispositions.length === count, 'invalid Feynman review');
  const seen = new Set<number>();
  return value.dispositions.map(entry => {
    assert(isObject(entry) && typeof entry.index === 'number' && Number.isInteger(entry.index) && entry.index >= 0 &&
      entry.index < count && !seen.has(entry.index) && (entry.status === 'passed' || entry.status === 'issues' ||
      entry.status === 'insufficient'), 'invalid Feynman disposition');
    seen.add(entry.index);
    return { index: entry.index, status: entry.status, reason: boundedText(entry.reason, 640) };
  });
}

interface Job { project_id: string; wiki_id: string; wiki_sha256: string; spec_version: number; attempt: number }
const jobWhere = 'project_id=$1 and wiki_id=$2 and wiki_sha256=$3 and spec_version=$4 and attempt=$5';

export async function enqueueFeynman(db: Pool | PoolClient, project: string, wikiId: string, markdown: string) {
  await db.query(`insert into feynman_jobs(project_id,wiki_id,wiki_sha256,spec_version,status)
    values($1,$2,$3,$4,'queued') on conflict do nothing`, [project, wikiId, sha256(markdown), specVersion]);
}

export async function queueFeynmanReplay(pool: Pool, project: string, wikiId: string) {
  const db = await pool.connect();
  try {
    await db.query('begin');
    const wiki = (await db.query<{ markdown: string }>(`select markdown from memory_documents where project_id=$1 and id=$2 for update`, [project, wikiId])).rows[0];
    assert(wiki, 'unknown Wiki', 404);
    const key = [project, wikiId, sha256(wiki.markdown), specVersion];
    const latest = (await db.query<{ attempt: number; status: string }>(`select attempt,status from feynman_jobs
      where project_id=$1 and wiki_id=$2 and wiki_sha256=$3 and spec_version=$4 order by attempt desc limit 1`, key)).rows[0];
    assert(!latest || !['queued', 'started', 'unknown'].includes(latest.status), 'prior Feynman attempt is pending or unresolved', 409);
    const attempt = (latest?.attempt ?? 0) + 1;
    await db.query(`insert into feynman_jobs(project_id,wiki_id,wiki_sha256,spec_version,attempt,status)
      values($1,$2,$3,$4,$5,'queued')`, [...key, attempt]);
    await db.query('commit');
    return { attempt, status: 'queued' };
  } catch (error) { await db.query('rollback'); throw error; } finally { db.release(); }
}

async function getEpisode(pool: Pool, project: string, episode: string) {
  return (await pool.query(eventSelect + ` join episode_events ee on ee.project_id=e.project_id and ee.event_id=e.id
    where ee.project_id=$1 and ee.episode_id=$2 order by ee.ordinal`, [project, episode])).rows.map(eventFromRow);
}

export async function processFeynman(pool: Pool, model: ChatModel) {
  if (!model.experiment) return false;
  const job = (await pool.query<Job>(`with next as (
      select project_id,wiki_id,wiki_sha256,spec_version,attempt from feynman_jobs where status='queued' and spec_version=$1
      order by created_at,wiki_id limit 1 for update skip locked
    ) update feynman_jobs j set status='started' from next n
    where (j.project_id,j.wiki_id,j.wiki_sha256,j.spec_version,j.attempt)=(n.project_id,n.wiki_id,n.wiki_sha256,n.spec_version,n.attempt) returning j.*`, [specVersion])).rows[0];
  if (!job) return false;
  const key = [job.project_id, job.wiki_id, job.wiki_sha256, job.spec_version, job.attempt];
  const finish = (status: string, cards: unknown[] = [], error?: string) => pool.query(`update feynman_jobs
    set status=$6,cards=$7,error=$8,finished_at=now() where ${jobWhere}`, [...key, status, JSON.stringify(cards), error]);
  const record = (column: 'generation_receipt' | 'review_receipt') => async (usage: unknown) => {
    await pool.query(`update feynman_jobs set ${column}=$6 where ${jobWhere}`, [...key, JSON.stringify(usage)]);
  };
  try {
    const wiki = (await pool.query<{ markdown: string; episode_id: string }>(`select markdown,episode_id from memory_documents
      where project_id=$1 and id=$2`, key.slice(0, 2))).rows[0];
    if (!wiki || sha256(wiki.markdown) !== job.wiki_sha256) { await finish('stale'); return true; }
    const evidence = episodeEvidence(await getEpisode(pool, job.project_id, wiki.episode_id));
    if (!evidence.excerpts.length) { await finish('abstained'); return true; }
    await pool.query(`update feynman_jobs set evidence_sha256=$6,coverage=$7 where ${jobWhere}`,
      [...key, evidence.basis, JSON.stringify(evidence.coverage)]);
    const episode = { coverage: evidence.coverage, episode_events: evidence.excerpts };
    const proposed = await model.experiment({ name: 'submit_feynman_cards', prompt: draftPrompt,
      payload: { ...episode, wiki: wiki.markdown }, maxOutputTokens: 2400 }, record('generation_receipt'));
    let cards;
    try { cards = validateFeynmanCards(proposed, evidence.excerpts); }
    catch (error) { await finish('invalid', [], (error as Error).message); return true; }
    await pool.query(`update feynman_jobs set proposals=$6 where ${jobWhere}`, [...key, JSON.stringify(cards)]);
    if (!cards.length) { await finish('abstained'); return true; }
    const reviewed = await model.experiment({ name: 'submit_feynman_review', prompt: reviewPrompt,
      payload: { ...episode, cards }, maxOutputTokens: 1400 }, record('review_receipt'));
    let dispositions;
    try { dispositions = validateFeynmanReview(reviewed, cards.length); }
    catch (error) { await finish('invalid', [], (error as Error).message); return true; }
    await pool.query(`update feynman_jobs set dispositions=$6 where ${jobWhere}`, [...key, JSON.stringify(dispositions)]);
    const accepted = cards.filter((_, index) => dispositions.some(d => d.index === index && d.status === 'passed'));
    await finish(accepted.length ? 'completed' : 'rejected', accepted);
  } catch (error) {
    await finish('unknown', [], error instanceof Error ? error.message.slice(0, 500) : 'unknown');
  }
  return true;
}
export async function readFeynmanCards(pool: Pool, project: string, wikiId: string, markdown?: string): Promise<unknown[]> {
  const row = (await pool.query<{ cards: unknown[]; status: string; episode_id: string; evidence_sha256: string }>(`select j.cards,j.status,j.evidence_sha256,w.episode_id
    from feynman_jobs j join memory_documents w on w.project_id=j.project_id and w.id=j.wiki_id
    where j.project_id=$1 and j.wiki_id=$2 and j.spec_version=$3
      and j.wiki_sha256=encode(sha256(convert_to(w.markdown,'UTF8')),'hex') and ($4::text is null or w.markdown=$4)
    order by j.attempt desc limit 1`, [project, wikiId, specVersion, markdown])).rows[0];
  if (row?.status !== 'completed') return [];
  const evidence = episodeEvidence(await getEpisode(pool, project, row.episode_id));
  return evidence.basis === row.evidence_sha256 ? row.cards : [];
}
