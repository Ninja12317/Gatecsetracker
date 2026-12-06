import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildVaultCardFromCopilotReply,
  inferSubjectIdFromText,
  parseClientCopilotSseLine,
} from './gateCopilotUtils';

test('parseClientCopilotSseLine parses status, delta, done, error, and [DONE] events accurately', () => {
  assert.deepEqual(
    parseClientCopilotSseLine('data: {"type":"status","status":"thinking"}'),
    { type: 'status', status: 'thinking' }
  );

  assert.deepEqual(
    parseClientCopilotSseLine('data: {"type":"delta","text":"$O(n \\\\log n)$"}'),
    { type: 'delta', text: '$O(n \\log n)$' }
  );

  const doneEv = parseClientCopilotSseLine(
    'data: {"type":"done","engine":"subq","modelUsed":"subq-savant-1.4","latencyMs":612,"usage":{"totalTokens":240}}'
  );
  assert.equal(doneEv.type, 'done');
  if (doneEv.type === 'done') {
    assert.equal(doneEv.engine, 'subq');
    assert.equal(doneEv.latencyMs, 612);
    assert.equal(doneEv.usage?.totalTokens, 240);
  }

  assert.deepEqual(
    parseClientCopilotSseLine('data: {"type":"error","message":"Stream dropped","statusCode":502}'),
    { type: 'error', message: 'Stream dropped', statusCode: 502 }
  );

  assert.deepEqual(parseClientCopilotSseLine('data: [DONE]'), { type: 'stream_end' });
  assert.deepEqual(parseClientCopilotSseLine(': heartbeat'), { type: 'ignore' });
});

test('inferSubjectIdFromText maps GATE CSE domain keywords and respects explicit context subjectId', () => {
  assert.equal(inferSubjectIdFromText('Explain Belady anomaly in paging and TLB'), 'os');
  assert.equal(inferSubjectIdFromText('How does BCNF differ from 3NF functional dependency?'), 'dbms');
  assert.equal(inferSubjectIdFromText('Compute tag bits for a 4-way set associative cache'), 'coa');
  assert.equal(inferSubjectIdFromText('Is CFL closed under intersection? Check Rice theorem.'), 'toc');
  assert.equal(inferSubjectIdFromText('Generic question text', 'cn'), 'cn');
});

test('buildVaultCardFromCopilotReply extracts formulaLatex, commonTrap, codeSnippet, and subject cleanly', () => {
  const reply = [
    '**Verdict:** Effective Memory Access Time with TLB hit ratio $h$ is fast.',
    '$$\\text{EMAT} = h(t_{\\text{TLB}} + t_m) + (1 - h)(t_{\\text{TLB}} + 2 t_m)$$',
    '- On a TLB hit, only 1 memory access is needed.',
    '- On a TLB miss, the page table in memory adds 1 extra access.',
    '**GATE Trap:** Watch whether $t_{\\text{TLB}}$ is searched in parallel or sequentially with memory!',
  ].join('\n');

  const card = buildVaultCardFromCopilotReply(
    reply,
    'What is the EMAT formula for single-level paging with TLB?',
    {
      key: 'syllabus:sub:os-vm',
      view: 'syllabus',
      label: 'OS · Virtual Memory & Paging',
      subjectId: 'os',
      topic: 'Virtual Memory & Paging',
      summary: 'Studying paging and TLB.',
    }
  );

  assert.equal(card.subject, 'os');
  assert.equal(card.kind, 'TRAP');
  assert.equal(card.subtopic, 'Virtual Memory & Paging');
  assert.equal(card.highYield, true);
  assert.match(card.formulaLatex || '', /\\text\{EMAT\}/);
  assert.match(card.commonTrap || '', /parallel or sequentially/);
  assert.match(card.gateTruth, /TLB hit ratio/);
  assert.ok(card.tagMatchKeywords.includes('os'));
});
