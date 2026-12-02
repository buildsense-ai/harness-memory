import type { Pool } from 'pg';
import { assert, sha256, type StoredEvent } from '../contracts.js';
import type { RequestBudget } from './budget.js';
import { boundedText, episodeEvidence, excerptQuotes } from './episode-evidence.js';
import type { ChatModel, RecordUsage } from './model.js';
import { isObject } from './output.js';

const prompt = `Compare a candidate Chinese task Wiki against its frozen Episode. Review historical fidelity only. Watch for a suggestion promoted to a decision, an assistant report promoted to verified tool output, a plan promoted to completion, loss of a qualifying condition, or a missing later correction that changes the final state. Injected old memory is only a historical reference. Preserve coverage and attribution. Omitted events are unknown. Accept only when the available evidence fully supports the significant claims and preserves the key corrections and limits. If the available source cannot settle a significant claim, mark insufficient. Do not rewrite the Wiki. Call submit_wiki_review with {status:"passed"|"issues"|"insufficient", findings:[{kind:"unsupported"|"attribution"|"condition"|"correction"|"completion"|"source_gap", wiki_quote:"exact substring or empty for an omission", evidence:[{event_ref,quote}], suggestion:"short explanation"}]}. Use exact source substrings. An empty evidence list is allowed only when evidence is absent. A passed result has no findings. An issues result has at least one finding.`;

export function validateWikiReview(value: unknown, markdown: string, evidence: ReturnType<typeof episodeEvidence>) {
  assert(isObject(value) && (value.status === 'passed' || value.status === 'issues' || value.status === 'insufficient') &&
    Array.isArray(value.findings) && value.findings.length <= 12, 'invalid Wiki review');
  assert(value.status !== 'passed' || !value.findings.length, 'passing review cannot have findings');
  assert(value.status !== 'issues' || value.findings.length > 0, 'Wiki issues require findings');
  const findings = value.findings.map(finding => {
    assert(isObject(finding) && ['unsupported', 'attribution', 'condition', 'correction', 'completion', 'source_gap'].includes(finding.kind as string), 'invalid Wiki finding');
    assert(typeof finding.wiki_quote === 'string' && Buffer.byteLength(finding.wiki_quote) <= 512 && markdown.includes(finding.wiki_quote), 'Wiki quote does not match');
    assert(finding.wiki_quote.trim() || finding.kind === 'source_gap' || finding.kind === 'correction', 'Wiki finding needs a claim or documented omission');
    return {
      kind: finding.kind,
      wiki_quote: finding.wiki_quote,
      evidence: excerptQuotes(finding.evidence, evidence.excerpts, finding.kind === 'source_gap' || finding.kind === 'unsupported' ? 0 : 1, 4),
      suggestion: boundedText(finding.suggestion, 1024),
    };
  });
  // With partial input the reviewer cannot rule out a missing later correction.
  const partial = evidence.coverage.omitted + evidence.coverage.truncated > 0;
  return { status: partial && value.status === 'passed' ? 'insufficient' : value.status, findings };
}

export function wikiReviewRequest(markdown: string, evidence: ReturnType<typeof episodeEvidence>) {
  return { name: 'submit_wiki_review', prompt, maxOutputTokens: 3000,
    payload: { markdown, coverage: evidence.coverage, episode_events: evidence.excerpts } };
}

export async function reviewWiki(
  pool: Pool, model: ChatModel, project: string, taskId: string, events: StoredEvent[],
  budget: RequestBudget, generate: (onUsage: RecordUsage) => Promise<string>,
) {
  assert(model.experiment, 'Wiki review model unavailable');
  const evidence = episodeEvidence(events);
  const key = [project, taskId];
  const promptVersion = model.wikiPromptVersion ?? 'v1';
  const prior = (await pool.query<{ status: string; markdown: string; content_sha256: string; evidence_sha256: string; prompt_version: string }>(
    'select status,markdown,content_sha256,evidence_sha256,prompt_version from wiki_reviews where project_id=$1 and task_id=$2', key,
  )).rows[0];
  if (prior) {
    assert(prior.status === 'passed', 'wiki_review_' + prior.status);
    assert(prior.prompt_version === promptVersion && prior.evidence_sha256 === evidence.basis &&
      prior.content_sha256 === sha256(prior.markdown), 'Wiki review basis changed');
    return prior.markdown;
  }

  const generationReceipts: unknown[] = [];
  const markdown = await generate(async usage => { generationReceipts.push(usage); });
  const inserted = await pool.query(`insert into wiki_reviews
    (project_id,task_id,content_sha256,markdown,markdown_units,unit_method,evidence_sha256,coverage,generation_receipts,prompt_version,status)
    values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'started') on conflict do nothing`,
  [...key, sha256(markdown), markdown, budget.count(markdown), budget.method, evidence.basis,
    JSON.stringify(evidence.coverage), JSON.stringify(generationReceipts), promptVersion]);
  assert(inserted.rowCount === 1, 'Wiki review already reserved');
  let result;
  try {
    const value = await model.experiment(wikiReviewRequest(markdown, evidence), async usage => {
      await pool.query('update wiki_reviews set review_receipt=$3 where project_id=$1 and task_id=$2', [...key, JSON.stringify(usage)]);
    });
    result = validateWikiReview(value, markdown, evidence);
  } catch (error) {
    await pool.query(`update wiki_reviews set status='unknown',finished_at=now(),result=$3 where project_id=$1 and task_id=$2`,
      [...key, JSON.stringify({ error: error instanceof Error ? error.message.slice(0, 500) : 'unknown' })]);
    throw error;
  }
  await pool.query('update wiki_reviews set status=$3,result=$4,finished_at=now() where project_id=$1 and task_id=$2',
    [...key, result.status, JSON.stringify(result)]);
  assert(result.status === 'passed', 'wiki_review_' + result.status);
  return markdown;
}
