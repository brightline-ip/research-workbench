import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';
import { startupProblems } from '../src/startup.js';
import { createOrchestrator } from '../src/orchestrator.js';
import { DiscoveryService } from '../src/discovery.js';
import { createModelChain, modelLabel, schemaForAnthropic } from '../src/model-chain.js';
import { isPermanentProviderFailure } from '../src/safety.js';
import { readiness } from '../src/readiness.js';

const env = { OPENAI_API_KEY: 'key-o', ANTHROPIC_API_KEY: 'key-a', FIREWORKS_API_KEY: 'key-f' };
const all = { ...env, MODEL_ORDER: 'openai, anthropic,fireworks' };
const draft = { research_brief: { topic: 'T', scope: 'S', research_questions: [], source_plan: [], limitations: [] }, article: { title: 'A', content_markdown: '# A' } };
const HOSTS = { 'api.openai.com': 'openai', 'api.anthropic.com': 'anthropic', 'api.fireworks.ai': 'fireworks' };
const good = {
  openai: value => ({ id: 'resp_1', output_text: JSON.stringify(value) }),
  anthropic: value => ({ id: 'msg_1', stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: JSON.stringify(value) }] }),
  fireworks: value => ({ id: 'fw_1', choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(value) } }] }),
};
const events = list => new Response(list.map(e => `data: ${JSON.stringify(e)}\n\n`).join(''));
// Turns a whole reply into the stream the provider would send.
const streamed = {
  anthropic: r => events([{ type: 'message_start', message: { id: r.id } }, ...r.content.flatMap((block, index) => [{ type: 'content_block_start', index, content_block: { type: block.type, text: '' } }, ...(block.type === 'text' ? [block.text.slice(0, 5), block.text.slice(5)].map(text => ({ type: 'content_block_delta', index, delta: { type: 'text_delta', text } })) : [])]), { type: 'message_delta', delta: { stop_reason: r.stop_reason } }, { type: 'message_stop' }]),
  fireworks: r => events([...r.choices[0].message.content.match(/[^]{1,9}/g).map(content => ({ id: r.id, choices: [{ delta: { content } }] })), { id: r.id, choices: [{ delta: {}, finish_reason: r.choices[0].finish_reason }] }]),
};
// replies: provider -> HTTP status to fail with, or a body, or a list of either. Missing means a good answer.
function network(value, replies = {}) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    const provider = HOSTS[new URL(url).host];
    calls.push({ provider, headers: options.headers, body: JSON.parse(options.body) });
    let reply = replies[provider];
    if (Array.isArray(reply)) reply = reply.shift();
    if (typeof reply === 'number') return Response.json({ error: { type: 'some_error' } }, { status: reply });
    reply ||= good[provider](value);
    return calls.at(-1).body.stream ? streamed[provider](reply) : Response.json(reply);
  };
  return { calls, fetchImpl, order: () => calls.map(c => c.provider) };
}
const quiet = { log: () => {} };
const orchestrate = (settings, net, chainOptions = quiet) => { const config = loadConfig(settings); return createOrchestrator(config, net.fetchImpl, createModelChain(config, chainOptions)); };
const askDraft = o => o.draft({ topic: 'T', instruction: 'I' });
const extraction = { assertions: [], coverage_complete: true, coverage_notes: 'none' };

test('other keys in the environment do nothing until MODEL_ORDER lists the provider', async () => {
  const net = network(draft, { openai: 500 });
  await assert.rejects(askDraft(orchestrate(env, net)));
  assert.deepEqual(net.order(), ['openai']);
});

test('ChatGPT first, then Anthropic, then Fireworks, each only when the one before fails', async () => {
  for (const [replies, expected] of [[{}, ['openai']], [{ openai: 429 }, ['openai', 'anthropic']], [{ openai: 401, anthropic: 529 }, ['openai', 'anthropic', 'fireworks']]]) {
    const net = network(draft, replies);
    assert.deepEqual(await askDraft(orchestrate(all, net)), draft);
    assert.deepEqual(net.order(), expected);
  }
});

test('each provider gets its own key and a request in its own format', async () => {
  const net = network(extraction, { openai: 500, anthropic: 500 });
  const result = await orchestrate(all, net).extractAssertions({ article_version_id: 'v', blocks: [] });
  assert.match(result.provider_response_id, /^fireworks:accounts\/fireworks\/models\/deepseek-v4p1-flash:fw_1$/);
  const [openai, anthropic, fireworks] = net.calls;
  assert.equal(openai.headers.authorization, 'Bearer key-o');
  assert.equal(anthropic.headers['x-api-key'], 'key-a');
  assert.equal(anthropic.headers.authorization, undefined);
  assert.equal(anthropic.headers['anthropic-version'], '2026-10-21');
  for (const refused of ['temperature', 'thinking', 'top_p']) assert.equal(anthropic.body[refused], undefined);
  assert.doesNotMatch(JSON.stringify(anthropic.body.output_config.format.schema), /"minimum"|"maximum"|"maxItems"/);
  assert.equal(fireworks.headers.authorization, 'Bearer key-f');
  assert.equal(fireworks.body.response_format.type, 'json_schema');
  for (const call of net.calls) assert.doesNotMatch(JSON.stringify(call.body), /key-[oaf]/);
});

test('refused, cut off or malformed backup replies move on instead of being used', async () => {
  for (const bad of [{ stop_reason: 'refusal', content: [] }, { stop_reason: 'max_tokens', content: [{ type: 'text', text: JSON.stringify(draft) }] }, { stop_reason: 'schema_enforcement_failed', content: [] }, { stop_reason: 'end_turn', content: [{ type: 'text', text: 'not json' }] }]) {
    const net = network(draft, { openai: 500, anthropic: bad });
    await askDraft(orchestrate(all, net));
    assert.deepEqual(net.order(), ['openai', 'anthropic', 'fireworks']);
  }
  const cut = network(draft, { fireworks: { choices: [{ finish_reason: 'length', message: { content: JSON.stringify(draft) } }] } });
  await assert.rejects(askDraft(orchestrate({ ...env, MODEL_ORDER: 'fireworks' }, cut)), error => error.providerReason === 'incomplete reply: length');
});

test('one line switches to Anthropic only', async () => {
  const settings = { ANTHROPIC_API_KEY: 'key-a', MODEL_ORDER: 'anthropic' };
  assert.deepEqual(startupProblems(loadConfig(settings)), []);
  const net = network(draft);
  await askDraft(orchestrate(settings, net));
  assert.deepEqual(net.order(), ['anthropic']);
  assert.equal(modelLabel(loadConfig(settings), 'gpt-5.4'), 'claude-opus-5-6');
});

test('a failed provider rests for five minutes, a single unusable reply does not rest it', async () => {
  let clock = 1000;
  const options = { ...quiet, now: () => clock };
  const net = network(draft, { openai: [429] }), o = orchestrate(all, net, options);
  await askDraft(o); await askDraft(o);
  assert.deepEqual(net.order(), ['openai', 'anthropic', 'anthropic']);
  clock += 5 * 60 * 1000; await askDraft(o);
  assert.equal(net.order().at(-1), 'openai');
  const once = network(draft, { openai: [{ output: [] }] }), p = orchestrate(all, once, options);
  await askDraft(p); await askDraft(p);
  assert.deepEqual(once.order(), ['openai', 'anthropic', 'openai']);
});

test('when all fail the error names them, and a temporary failure is not reported as permanent', async () => {
  const net = network(draft, { openai: 401, anthropic: 529, fireworks: 401 });
  await assert.rejects(askDraft(orchestrate(all, net)), error => {
    assert.match(error.providerReason, /^HTTP 529: some_error from Anthropic; also failed: OpenAI \(HTTP 401: some_error\), Fireworks \(HTTP 401: some_error\)$/);
    assert.equal(isPermanentProviderFailure(error.providerReason), false);
    return true;
  });
});

test('usage limits and other local errors never move on to another provider', async () => {
  let calls = 0;
  const limited = async () => { calls++; throw Object.assign(new Error('limit'), { statusCode: 429, publicMessage: 'limit' }); };
  await assert.rejects(askDraft(createOrchestrator(loadConfig(all), limited)), /limit/);
  assert.equal(calls, 1);
});

test('startup names a missing key or unknown provider and never a value', () => {
  assert.match(startupProblems(loadConfig({ OPENAI_API_KEY: 'key-o', MODEL_ORDER: 'openai,anthropic' })).join(), /ANTHROPIC_API_KEY is not set/);
  assert.match(startupProblems(loadConfig({ ...env, MODEL_ORDER: 'openai,gemini' })).join(), /may contain only/);
  assert.match(startupProblems(loadConfig({ ...env, MODEL_ORDER: ',' })).join(), /^$/);
  assert.deepEqual(startupProblems(loadConfig(all)), []);
});

test('discovery backs up to Anthropic web search, resumes a paused search, and never uses Fireworks', async () => {
  const found = { candidates: [{ canonical_url: 'https://www.uspto.gov/x' }], coverage_notes: '' };
  const paused = { id: 'm0', stop_reason: 'pause_turn', container: { id: 'c1' }, content: [{ type: 'server_tool_use', id: 's' }], usage: { server_tool_use: { web_search_requests: 1 } } };
  const search = replies => { const config = loadConfig(all), net = network(found, replies); return { net, service: new DiscoveryService(null, null, { directConfig: config, openaiApiKey: 'key-o', modelChain: createModelChain(config, quiet), fetchImpl: net.fetchImpl }) }; };
  const ok = search({ openai: 500, anthropic: [paused] });
  const result = await ok.service.externalCandidates([{ assertion_id: 'a', assertion_text: 't' }]);
  assert.equal(result.provider, 'anthropic'); assert.equal(result.web_search_calls, 1);
  const last = ok.net.calls.at(-1).body;
  assert.equal(last.container, 'c1'); assert.equal(last.messages.at(-1).role, 'assistant');
  const unsearched = search({ openai: 500 });
  await assert.rejects(unsearched.service.externalCandidates([{ assertion_id: 'a', assertion_text: 't' }]));
  assert.deepEqual(unsearched.net.order(), ['openai', 'anthropic']);
});

test('the stored model name and the readiness panel show the order and the last switch', async () => {
  const config = loadConfig(all);
  assert.equal(modelLabel(config, 'gpt-5.4'), 'gpt-5.4 (backup: claude-opus-5-6, accounts/fireworks/models/deepseek-v4p1-flash)');
  assert.equal(modelLabel(loadConfig(env), 'gpt-5.4'), 'gpt-5.4');
  const chain = createModelChain(config, quiet);
  await createOrchestrator(config, network(draft, { openai: 429 }).fetchImpl, chain).draft({ topic: 'T', instruction: 'I' });
  const { checks } = await readiness({ query: async () => { throw new Error('no database'); } }, config, fetch, chain);
  const detail = checks.find(c => c.name === 'draft_model').detail;
  assert.match(detail, /OpenAI, then Anthropic, then Fireworks/); assert.match(detail, /Anthropic answered at .* because OpenAI failed \(HTTP 429/);
});

test('schema limits become words for Anthropic, and property names are kept', () => {
  assert.deepEqual(schemaForAnthropic({ type: 'object', properties: { minimum: { type: 'number', minimum: 0, maximum: 1 } } }),
    { type: 'object', properties: { minimum: { type: 'number', description: 'minimum 0, maximum 1' } } });
});

test('a bad key is reported ahead of one unusable backup reply', async () => {
  const net = network(draft, { openai: 401, anthropic: { stop_reason: 'refusal', content: [] } });
  await assert.rejects(askDraft(orchestrate({ ...env, MODEL_ORDER: 'openai,anthropic' }, net)), error => /^HTTP 401.*from OpenAI; also failed: Anthropic \(the model refused/.test(error.providerReason) && isPermanentProviderFailure(error.providerReason));
  assert.equal(isPermanentProviderFailure('incomplete reply: max_tokens'), true);
});

test('a provider that refuses every request is rested after three', async () => {
  const net = network(draft, { openai: 400 }), o = orchestrate(all, net);
  for (let i = 0; i < 5; i++) await askDraft(o);
  assert.equal(net.order().filter(p => p === 'openai').length, 3);
});

test('a late success from before a failure does not end the rest', async () => {
  let clock = 1000, finish;
  const chain = createModelChain(loadConfig(all), { ...quiet, now: () => clock });
  const slow = chain.run({ openai: () => new Promise(resolve => { finish = resolve; }) });
  clock++;
  await chain.run({ openai: async () => { throw Object.assign(new Error('x'), { providerReason: 'HTTP 429' }); }, anthropic: async () => 'a' });
  finish('late'); await slow;
  assert.equal(await chain.run({ openai: async () => 'o', anthropic: async () => 'a' }), 'a');
});

test('a stream that breaks off or reports an error moves on', async () => {
  const cut = async (url, options) => HOSTS[new URL(url).host] === 'anthropic' ? events([{ type: 'message_start', message: { id: 'm' } }, { type: 'error', error: { type: 'overloaded_error', message: 'private' } }]) : network(draft).fetchImpl(url, options);
  const config = loadConfig({ ...env, MODEL_ORDER: 'anthropic,openai' }), chain = createModelChain(config, quiet);
  assert.deepEqual(await createOrchestrator(config, cut, chain).draft({ topic: 'T', instruction: 'I' }), draft);
  assert.equal(chain.lastSwitch().reason, 'stream error: overloaded_error');
});
