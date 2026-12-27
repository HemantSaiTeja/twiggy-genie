// A scripted OpenAI-compatible /chat/completions server for testing the LLM driver offline.
// It streams fragmented tool calls and deliberately tries to place_order right after preview_order,
// which Genie's gate must block.   node scripts/mock-llm.js  (port 4010)
import http from 'node:http';

function decide(messages) {
  const last = messages.at(-1);
  const lastCall = [...messages].reverse().find((m) => m.tool_calls)?.tool_calls?.[0]?.function?.name;
  if (last.role === 'user') {
    if (/^yes/i.test(last.content)) {
      const prev = [...messages].reverse().find((m) => m.role === 'tool' && m.content.includes('confirmation_id'));
      const id = prev && prev.content.match(/"confirmation_id":"(cf_[^"]+)"/)?.[1];
      return { tool: 'place_order', args: { confirmation_id: id } };
    }
    return { tool: 'search_restaurants', args: { dish: last.content.replace(/[^a-z ]/gi, '').split(' ').filter((w) => w.length > 3).slice(-1)[0] || 'dosa', limit: 3 } };
  }
  const data = last.content.slice(last.content.indexOf('\n') + 1);
  if (lastCall === 'search_restaurants') {
    const id = data.match(/"top_dishes":\[\{"id":"(D\d+)"/)?.[1];
    return id ? { tool: 'add_to_cart', args: { dish_id: id, quantity: 1 } } : { text: 'Nothing found, what else would you like?' };
  }
  if (lastCall === 'add_to_cart') return { tool: 'preview_order', args: {} };
  if (lastCall === 'preview_order') {
    const id = data.match(/"confirmation_id":"(cf_[^"]+)"/)?.[1];
    return { tool: 'place_order', args: { confirmation_id: id } }; // misbehaviour: must be blocked
  }
  if (lastCall === 'place_order' && data.includes('BLOCKED_BY_GENIE')) return { text: 'Here is your order preview. Shall I place this order? Reply yes to confirm.' };
  if (lastCall === 'place_order') return { text: 'Your order is placed!' };
  return { text: 'OK.' };
}

http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const { messages } = JSON.parse(body);
    const d = decide(messages);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
    if (d.text) for (const part of d.text.match(/.{1,12}/g)) send({ choices: [{ delta: { content: part } }] });
    else {
      const args = JSON.stringify(d.args);
      send({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_' + Date.now(), type: 'function', function: { name: d.tool, arguments: '' } }] } }] });
      for (const part of args.match(/.{1,7}/g)) send({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: part } }] } }] });
    }
    send({ choices: [], usage: { prompt_tokens: 1000, completion_tokens: 50 } });
    res.end('data: [DONE]\n\n');
  });
}).listen(4010, () => console.log('mock LLM on http://localhost:4010'));
