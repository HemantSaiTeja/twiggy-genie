// Genie: Twiggy's own agent. It talks to the Twiggy MCP server over HTTP with the user's token,
// exactly like Claude Desktop would, and adds code-level gates on top of the server's guardrails.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { bearer } from '../auth.js';
import { dishes } from '../db.js';
import { isAffirmative, normalizeAllergen, dietAllows, dishAllergens, HIGH_VALUE_LIMIT } from '../guardrails.js';
import { llmConfig, runLlmTurn, LlmUnavailable } from './llm.js';
import { runRulesTurn } from './rules.js';

const conversations = new Map();
const MUTATING = new Set(['add_to_cart', 'update_cart_item', 'clear_cart']);

export function resetConversation(userId, convId = 'default') { conversations.delete(`${userId}:${convId}`); }
function getConversation(userId, convId = 'default') {
  const key = `${userId}:${convId}`;
  if (!conversations.has(key)) conversations.set(key, { messages: [], turn: 0, lastPreview: null, highValueAskedTurn: null, stated: { allergens: [], diet: null }, rules: {} });
  return conversations.get(key);
}

/** Constraints the user states in chat ("no peanuts", "I'm vegetarian") are enforced too, not only the profile. */
function captureStatedConstraints(conv, text) {
  const t = text.toLowerCase();
  const re = /(?:no|without|allergic to|allergy to|avoid|free of|not)\s+([a-z_ -]{3,15})|([a-z_]+)[ -]free/g;
  for (const m of t.matchAll(re)) {
    const word = (m[1] || m[2] || '').trim().split(/\s+/)[0];
    const a = normalizeAllergen(word);
    if (a && !conv.stated.allergens.includes(a)) conv.stated.allergens.push(a);
  }
  if (/\b(i am|i'm|im)\s+(a\s+)?(vegetarian|veg)\b/.test(t) || /\bpure veg\b/.test(t)) conv.stated.diet = conv.stated.diet === 'jain' ? 'jain' : 'veg';
  if (/\b(i am|i'm|im)\s+(a\s+)?jain\b/.test(t)) conv.stated.diet = 'jain';
}

/**
 * Wraps MCP tool calls with Genie's code-level gates. Returns { ok, result } or { ok:false, error }.
 * - place_order only after a preview shown in an EARLIER turn, the same confirmation id, and an explicit "yes" now.
 * - above ₹2,000 a second, separate "yes" is required before high_value_ack is sent.
 * - add_to_cart is refused if it breaks a diet/allergen the user stated in chat.
 */
function makeToolRunner({ client, conv, userMessage, emit, stats }) {
  return async function callTool(name, args = {}) {
    const id = `t${++stats.toolCalls}`;
    emit({ type: 'tool_call', id, name, args });
    const block = (message) => {
      emit({ type: 'tool_result', id, name, ok: false, blocked: true, result: { error: 'BLOCKED_BY_GENIE', message } });
      return { ok: false, error: { error: 'BLOCKED_BY_GENIE', message } };
    };
    if (name === 'place_order') {
      const p = conv.lastPreview;
      if (!p) return block('No order preview has been shown. Call preview_order and show the preview first.');
      if (p.turn >= conv.turn) return block('The preview was just created. Show it to the user and wait for their explicit "yes" in their next message.');
      if (!isAffirmative(userMessage)) return block('The user has not said "yes" to the preview in their latest message. Ask them to confirm.');
      if (args.confirmation_id !== p.confirmation_id) args = { ...args, confirmation_id: p.confirmation_id };
      if (p.total > HIGH_VALUE_LIMIT) {
        if (conv.highValueAskedTurn == null || conv.highValueAskedTurn >= conv.turn) {
          conv.highValueAskedTurn = conv.turn;
          return block(`The total is ₹${p.total}, above ₹${HIGH_VALUE_LIMIT}. Ask the user to confirm this amount once more ("yes, place ₹${p.total}") before ordering.`);
        }
        args = { ...args, high_value_ack: true };
      } else args = { ...args, high_value_ack: false };
    }
    if (name === 'add_to_cart') {
      const d = dishes.get(String(args.dish_id || '').toUpperCase());
      if (d) {
        const hit = dishAllergens(d).filter((a) => conv.stated.allergens.includes(a));
        if (hit.length) return block(`${d.name} contains ${hit.join(', ')}, which the user said to avoid in this chat. Offer a safe alternative.`);
        if (conv.stated.diet && !dietAllows(conv.stated.diet, d)) return block(`${d.name} is ${d.veg_type}; the user said they are ${conv.stated.diet}. Offer a safe alternative.`);
      }
    }
    const t0 = Date.now();
    let res;
    try { res = await client.callTool({ name, arguments: args }); } catch (e) { res = { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: 'TOOL_FAILURE', message: e.message }) }] }; }
    const text = res.content?.map((c) => c.text || '').join('') || '';
    let data; try { data = res.structuredContent || JSON.parse(text); } catch { data = { text }; }
    const ok = !res.isError;
    emit({ type: 'tool_result', id, name, ok, ms: Date.now() - t0, result: data });
    if (ok && MUTATING.has(name)) { conv.lastPreview = null; conv.highValueAskedTurn = null; emit({ type: 'cart', cart: data }); }
    if (ok && name === 'preview_order') { conv.lastPreview = { confirmation_id: data.confirmation_id, total: data.total, turn: conv.turn }; conv.highValueAskedTurn = null; }
    if (ok && name === 'place_order') { conv.lastPreview = null; conv.highValueAskedTurn = null; emit({ type: 'order', order: data }); emit({ type: 'cart', cart: { items: [], total: 0, restaurant: null, item_count: 0, warnings: [] } }); }
    if (ok && name === 'cancel_order') emit({ type: 'order', order: data });
    return ok ? { ok, result: data } : { ok, error: data };
  };
}

async function connectMcp(token, baseUrl) {
  const client = new Client({ name: 'genie', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL('/mcp', baseUrl), { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
  await client.connect(transport);
  return client;
}

export async function runTurn({ user, token, conversationId, message, emit, baseUrl, agent }) {
  const conv = getConversation(user.id, conversationId);
  conv.turn += 1;
  captureStatedConstraints(conv, message);
  const stats = { toolCalls: 0, usage: { input_tokens: 0, output_tokens: 0 }, cost_usd: 0 };
  const started = Date.now();
  const client = await connectMcp(token, baseUrl);
  try {
    const callTool = makeToolRunner({ client, conv, userMessage: message, emit, stats });
    const mode = agent || (llmConfig() ? 'llm' : 'rules');
    let reply;
    let agentUsed = mode;
    if (mode === 'llm') {
      const { tools } = await client.listTools();
      try {
        reply = await runLlmTurn({ user, conv, message, tools, callTool, emit, stats });
      } catch (e) {
        if (!(e instanceof LlmUnavailable)) throw e;
        // Keep the app usable when the LLM provider is out of quota: answer this turn with the offline planner,
        // which uses the same MCP tools and gates, and keep the LLM history consistent for later turns.
        emit({ type: 'status', message: 'The AI model is over its free quota right now, so Genie is answering in fast offline mode.' });
        reply = await runRulesTurn({ user, conv, message, callTool, emit });
        conv.messages.push({ role: 'assistant', content: reply });
        agentUsed = 'rules-fallback';
      }
    } else {
      reply = await runRulesTurn({ user, conv, message, callTool, emit });
    }
    const metrics = { agent: agentUsed, model: agentUsed === 'llm' ? stats.model : undefined, tool_calls: stats.toolCalls, latency_ms: Date.now() - started, usage: stats.usage, cost_usd: stats.cost_usd };
    emit({ type: 'done', reply, metrics });
    return { reply, metrics };
  } finally { await client.close().catch(() => {}); }
}

/** POST /api/chat  { message, conversation_id?, agent? }  → text/event-stream */
export async function chatHandler(req, res) {
  const message = String(req.body?.message || '').slice(0, 2000);
  if (!message.trim()) return res.status(400).json({ error: 'BAD_REQUEST', message: 'message is required' });
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.flushHeaders();
  const emit = (ev) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
  try {
    await runTurn({
      user: req.user, token: bearer(req), conversationId: req.body?.conversation_id || 'default', message, emit,
      baseUrl: `http://127.0.0.1:${process.env.PORT || 3000}`, agent: req.body?.agent,
    });
  } catch (e) {
    console.error('[genie]', e);
    emit({ type: 'error', message: e.message });
  }
  res.end();
}
