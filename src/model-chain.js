import { fetchEvents, fetchJson, isPermanentProviderFailure } from './safety.js';

// Which AI provider answers, and what happens when it cannot. MODEL_ORDER lists the providers to try, first to last.
// Only listed providers ever receive article text: a key that merely exists in the environment does nothing.
export const PROVIDER_LABELS = { openai: 'OpenAI', anthropic: 'Anthropic', fireworks: 'Fireworks' };
export const PROVIDER_KEYS = { openai: 'openaiApiKey', anthropic: 'anthropicApiKey', fireworks: 'fireworksApiKey' };
const RETRY_FAILED_PROVIDER_MS = 5 * 60 * 1000;

export function parseModelOrder(value) {
  const names = String(value || 'openai').split(',').map(name => name.trim().toLowerCase()).filter(Boolean);
  return [...new Set(names)];
}
export const modelOrder = config => config.modelOrder?.length ? config.modelOrder : ['openai'];
const backupModel = (config, provider) => provider === 'anthropic' ? config.anthropicModel : config.fireworksModel;

// The name stored on a run. It lists the backups too, because any of them may have answered part of the run;
// provider_response_id says which one answered a given claim. searchOnly leaves out Fireworks, which has no web search.
export function modelLabel(config, openaiModel, { searchOnly = false } = {}) {
  if (config.orchestrationMode === 'n8n') return openaiModel;
  const names = modelOrder(config).filter(provider => !(searchOnly && provider === 'fireworks')).map(provider => provider === 'openai' ? openaiModel : backupModel(config, provider));
  return names.length > 1 ? `${names[0]} (backup: ${names.slice(1).join(', ')})` : names[0] || 'none (stored sources only)';
}

export function createModelChain(config, { now = Date.now, log = console.warn } = {}) {
  const order = modelOrder(config), failedAt = new Map(), strikes = new Map();
  let lastSwitch = null;
  const resting = provider => failedAt.has(provider) && now() - failedAt.get(provider) < RETRY_FAILED_PROVIDER_MS;
  return {
    order,
    lastSwitch: () => lastSwitch,
    // calls maps a provider to a function that makes the request. Providers without one are skipped.
    async run(calls) {
      const able = order.filter(provider => calls[provider]);
      // A provider that just failed goes to the back for five minutes, so a long run does not wait on it for every claim.
      const queue = [...able.filter(p => !resting(p)), ...able.filter(resting)];
      const failures = [];
      for (const provider of queue) {
        const started = now();
        try {
          const result = await calls[provider]();
          strikes.delete(provider);
          // In a parallel run an older call can finish after a newer one failed; that is no sign of recovery.
          if (!(failedAt.get(provider) >= started)) failedAt.delete(provider);
          if (failures.length) {
            lastSwitch = { at: new Date(now()).toISOString(), from: failures[0].provider, to: provider, reason: failures[0].error.providerReason };
            log(`AI provider switch: ${failures.map(f => `${PROVIDER_LABELS[f.provider]} failed (${f.error.providerReason})`).join('; ')}; ${PROVIDER_LABELS[provider]} answered.`);
          }
          return result;
        } catch (error) {
          // Only a provider failure moves on. Usage limits, database problems and code errors stop here as before.
          if (!error?.providerReason) throw error;
          // One refused request may be about that request only. Three in a row are about the provider.
          const oneRequest = error.requestSpecific || /^HTTP (400|413)\b/.test(error.providerReason);
          strikes.set(provider, (strikes.get(provider) || 0) + 1);
          if (!oneRequest || strikes.get(provider) >= 3) failedAt.set(provider, now());
          failures.push({ provider, error });
        }
      }
      if (!failures.length) throw new Error('No AI provider is configured for this operation');
      if (failures.length === 1) throw failures[0].error;
      log(`Every AI provider failed: ${failures.map(f => `${PROVIDER_LABELS[f.provider]} (${f.error.providerReason})`).join('; ')}.`);
      // Report a temporary failure first when there is one, because then a retry can still help.
      const permanent = f => isPermanentProviderFailure(f.error.providerReason);
      const lead = failures.find(f => !permanent(f) && !f.error.requestSpecific) || failures.find(permanent) || failures[0];
      const others = failures.filter(f => f !== lead).map(f => `${PROVIDER_LABELS[f.provider]} (${f.error.providerReason})`).join(', ');
      throw Object.assign(lead.error, { providerReason: `${lead.error.providerReason} from ${PROVIDER_LABELS[lead.provider]}; also failed: ${others}` });
    },
  };
}

// A 200 with nothing usable is a provider failure, like an outage: it says nothing about the claim.
// It concerns this request only, so the provider is not rested.
export function unusableReply(reason) {
  return Object.assign(new Error(`The AI provider returned an unusable reply (${reason}).`), { providerReason: reason, requestSpecific: true });
}
export function parseReply(text) {
  if (!text) throw unusableReply('reply contained no text');
  let value;
  try { value = JSON.parse(text); } catch { throw unusableReply('reply text was not valid JSON'); }
  if (value === null || typeof value !== 'object' || !Object.keys(value).length) throw unusableReply('reply text was empty');
  return value;
}

const LIMITS = { minimum: 'minimum', maximum: 'maximum', maxItems: 'at most this many items:', minItems: 'at least this many items:' };
// Anthropic refuses numeric and array limits in a schema, so they move into the description. The app checks replies itself.
export function schemaForAnthropic(schema) {
  if (Array.isArray(schema)) return schema.map(schemaForAnthropic);
  if (!schema || typeof schema !== 'object') return schema;
  const notes = Object.keys(LIMITS).filter(key => typeof schema[key] === 'number').map(key => `${LIMITS[key]} ${schema[key]}`);
  const copy = Object.fromEntries(Object.entries(schema).filter(([key]) => !(key in LIMITS && typeof schema[key] === 'number')).map(([key, value]) => [key, schemaForAnthropic(value)]));
  if (notes.length) copy.description = [schema.description, notes.join(', ')].filter(Boolean).join('. ');
  return copy;
}

async function anthropicStream(fetchImpl, url, options) {
  const reply = { id: null, stop_reason: null, content: [] };
  await fetchEvents(fetchImpl, url, options, event => {
    if (event.type === 'error') throw Object.assign(new Error('Anthropic stream error'), { providerReason: `stream error${/^[a-z_]{1,40}$/.test(event.error?.type || '') ? `: ${event.error.type}` : ''}` });
    if (event.type === 'message_start') reply.id = event.message?.id || null;
    if (event.type === 'content_block_start') reply.content[event.index] = { type: event.content_block?.type, text: event.content_block?.text || '' };
    if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') reply.content[event.index].text += event.delta.text;
    if (event.type === 'message_delta') reply.stop_reason = event.delta?.stop_reason || reply.stop_reason;
  });
  return reply;
}

const MAX_RESUMES = 5;
// Anthropic Messages API. With webSearch, Claude searches on Anthropic's side and can pause a long turn, which is resumed.
export async function anthropicStructured(config, fetchImpl, { instructions, input, schema, webSearch = false }) {
  const messages = [{ role: 'user', content: input }];
  let searches = 0, container = null, payload;
  for (let turn = 0; ; turn++) {
    // A search turn may have to be sent back unchanged, so it is read whole. Anything else streams, because a long
    // article can take longer to answer than an idle connection survives.
    payload = await (webSearch ? fetchJson : anthropicStream)(fetchImpl, 'https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': config.anthropicApiKey, 'anthropic-version': '2026-10-21' },
      body: JSON.stringify({
        model: config.anthropicModel, max_tokens: webSearch ? 16000 : 64000, stream: !webSearch, system: instructions, messages,
        output_config: { effort: 'medium', format: { type: 'json_schema', schema: schemaForAnthropic(schema) } },
        ...(webSearch ? { tools: [{ type: 'web_search_20260318', name: 'web_search', max_uses: 8 }] } : {}),
        ...(container ? { container } : {}),
      }),
    });
    searches += Number(payload?.usage?.server_tool_use?.web_search_requests) || 0;
    container = payload?.container?.id || container;
    if (payload?.stop_reason !== 'pause_turn') break;
    if (turn >= MAX_RESUMES) throw unusableReply('incomplete reply: still searching');
    messages.push({ role: 'assistant', content: payload.content });
  }
  if (payload?.stop_reason === 'refusal') throw unusableReply('the model refused the request');
  if (payload?.stop_reason !== 'end_turn') throw unusableReply(/^[a-z_]{1,40}$/.test(payload?.stop_reason || '') ? `incomplete reply: ${payload.stop_reason}` : 'incomplete reply');
  const text = Array.isArray(payload.content) ? payload.content.filter(block => block?.type === 'text').at(-1)?.text : null;
  return { value: parseReply(text), responseId: `anthropic:${config.anthropicModel}:${payload.id || 'no-id'}`, searches };
}

// DeepSeek and other open models on Fireworks, through chat completions. The docs ask for the schema in the prompt as well.
export async function fireworksStructured(config, fetchImpl, { instructions, input, schema, name }) {
  const choice = { finish_reason: null, text: '' };
  let id = null;
  await fetchEvents(fetchImpl, 'https://api.fireworks.ai/inference/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${config.fireworksApiKey}` },
    body: JSON.stringify({
      model: config.fireworksModel, max_tokens: 32000, stream: true,
      messages: [{ role: 'system', content: `${instructions}\n\nReply with one JSON object that follows this JSON schema, and nothing else:\n${JSON.stringify(schema)}` }, { role: 'user', content: input }],
      response_format: { type: 'json_schema', json_schema: { name, schema } },
    }),
  }, event => {
    if (event.error) throw Object.assign(new Error('Fireworks stream error'), { providerReason: 'stream error' });
    id = event.id || id;
    choice.text += event.choices?.[0]?.delta?.content || '';
    choice.finish_reason = event.choices?.[0]?.finish_reason || choice.finish_reason;
  });
  if (choice.finish_reason !== 'stop') throw unusableReply(/^[a-z_]{1,40}$/.test(choice.finish_reason || '') ? `incomplete reply: ${choice.finish_reason}` : 'incomplete reply');
  return { value: parseReply(choice.text), responseId: `fireworks:${config.fireworksModel}:${id || 'no-id'}` };
}
