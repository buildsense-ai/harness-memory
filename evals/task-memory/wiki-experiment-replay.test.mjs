import { afterEach, expect, it, vi } from 'vitest';
import { CompatibleChatModel } from '../../src/extraction/model.js';
import { memoryGenerationPrompt, memoryGenerationPromptV2 } from '../../src/extraction/memory-prompts.js';
import { episodeEvidence } from '../../src/extraction/episode-evidence.js';
import { validateWikiReview, wikiReviewRequest } from '../../src/extraction/wiki-review.js';

const thread = { thread_id: 'T1', title: '整理历史结果', desired_outcome: '确定现在采用的口径', include_topics: [], exclude_topics: [], boundary_note: '同一历史任务' };
const event = (ordinal, kind, text) => ({ ref: `evt_${ordinal}`, kind, text, content: text, raw_ref: `raw_${ordinal}`, pointer: '/content', order: ordinal, offset: ordinal, fidelity: 'fixture' });
const cases = [
  { name: '覆盖范围', events: [event(1, 'query', '只读检查该功能，本轮有没有远端调用？'), event(2, 'tool_result', '本次记录只含本轮调用，没有远端访问。')], old: '本任务没有远端调用。', fixed: '本轮工具记录没有远端调用，之前的调用待核。', kind: 'condition', quote: '只含本轮调用' },
  { name: '条件句', events: [event(1, 'query', '如果过审就采用 compact 模式。')], old: '已决定采用 compact 模式。', fixed: 'compact 模式待过审后才采用。', kind: 'completion', quote: '如果过审' },
  { name: '口径纠正', events: [event(1, 'query', '统计三批样品；先按湿重。'), event(2, 'query', '纠正：采用 dry_mass，按湿重生成的表作废。'), event(3, 'tool_result', '第二次重算完成，输出 results.csv。')], old: '使用湿重生成结果。', fixed: '采用 dry_mass，湿重表作废。重算输出 results.csv。', kind: 'correction', quote: '采用 dry_mass' },
  { name: '复杂接续', events: [
    event(1, 'query', '在 staging 分批核验 /reports/samples.csv；生产必须单独批准。'),
    event(2, 'tool_result', '第 1 页仅 12 条，next_cursor=page2。'),
    event(3, 'query', '废弃第一页总量，继续取页并按 sample_id 去重。'),
    event(4, 'tool_result', '去重后 28 条；末页 next_cursor=null。写入 /reports/samples.csv。'),
    event(5, 'query', '先保留 staging 报告，生产等批准。'),
  ], old: '核验完成，全部环境均可使用旧表。', fixed: 'staging 已翻至末页，按 sample_id 去重后 28 条，结果在 /reports/samples.csv。第一页的 12 条不再作总量。生产待单独批准。', kind: 'correction', quote: '废弃第一页总量' },
];

const limits = { count: value => Buffer.byteLength(value), context: 120000, output: 4096, margin: 2000, stage1: 80000, stage2: 80000, method: 'fixture-utf8-bytes' };
const config = { baseUrl: 'http://model.invalid', key: 'fixture', model: 'fixture', maxOutputTokens: 4096 };
afterEach(() => vi.unstubAllGlobals());

it.each(cases)('replays fixed Stage 2 inputs and an independent review for $name', async sample => {
  const markdown = body => `# ${sample.name}\n\n${body}`;
  const relevant = sample.events.find(e => e.text.includes(sample.quote));
  const raw = [];
  vi.stubGlobal('fetch', async (_url, init) => {
    const req = JSON.parse(init.body);
    const name = req.tools[0].function.name;
    raw.push(req);
    let result;
    if (name === 'submit_memory_document') result = { markdown: markdown(req.messages[0].content.includes(memoryGenerationPromptV2) ? sample.fixed : sample.old) };
    else {
      const { markdown: candidate } = JSON.parse(req.messages[1].content);
      result = candidate === markdown(sample.old) ? { status: 'issues', findings: [{ kind: sample.kind,
        wiki_quote: sample.old, evidence: [{ event_ref: relevant.ref, quote: sample.quote }], suggestion: '保留原始条件和纠正。' }] }
        : { status: 'passed', findings: [] };
    }
    return new Response(JSON.stringify({ usage: { prompt_tokens: 100, completion_tokens: 25 }, choices: [{ message: {
      tool_calls: [{ id: 'fixed-response', type: 'function', function: { name, arguments: JSON.stringify(result) } }],
    } }] }));
  });
  const receipts = [];
  const record = async usage => { receipts.push(usage); };
  const v1 = new CompatibleChatModel(config, limits);
  const v2 = new CompatibleChatModel({ ...config, wikiPromptVersion: 'v2' }, limits);
  const baseline = await v1.memory(thread, [], sample.events, record);
  const variant = await v2.memory(thread, [], sample.events, record);
  expect(raw[0].messages[0].content).toContain(memoryGenerationPrompt);
  expect(raw[1].messages[0].content).toContain(memoryGenerationPromptV2);
  expect(raw[0].messages[1]).toEqual(raw[1].messages[1]);
  for (const [model, request] of [[v1, raw[0]], [v2, raw[1]]]) {
    expect(model.inputTokens('stage2', sample.events, thread)).toBe(limits.count(JSON.stringify({ messages: request.messages, tools: request.tools })) + 2048);
  }
  const evidence = episodeEvidence(sample.events);
  const review = async ({ markdown: doc }) => validateWikiReview(await v2.experiment(wikiReviewRequest(doc, evidence), record), doc, evidence);
  expect((await review(baseline)).status).toBe('issues');
  expect((await review(variant)).status).toBe('passed');
  expect(baseline.markdown).toBe(markdown(sample.old));
  expect(variant.markdown).toBe(markdown(sample.fixed));
  expect(receipts).toHaveLength(4);
  expect(receipts.every(r => r.usage.completion_tokens === 25)).toBe(true);
});

it('records omitted material and does not pass a positive review over incomplete evidence', () => {
  const evidence = episodeEvidence([event(1, 'tool_result', '截'.repeat(3000))], 100);
  expect(evidence.coverage).toEqual({ event_count: 1, omitted: 1, truncated: 0, omitted_ordinal_ranges: [[0, 0]] });
  expect(validateWikiReview({ status: 'passed', findings: [] }, '# 例\n\n结果可能缺失。', evidence).status).toBe('insufficient');
});
