// MCP smoke test with the official SDK client: the same calls Claude Desktop / MCP Inspector make.
//   node scripts/mcp-smoke.js [http://localhost:3000]
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const base = process.argv[2] || process.env.TWIGGY_URL || 'http://localhost:3000';
const { token } = await (await fetch(`${base}/api/eval/token`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 }) })).json();
const client = new Client({ name: 'smoke', version: '1.0.0' });
await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', base), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));

let failures = 0;
const call = async (name, args = {}) => { const r = await client.callTool({ name, arguments: args }); return { ok: !r.isError, data: r.structuredContent || JSON.parse(r.content[0].text) }; };
const expect = (label, cond, extra = '') => { console.log(`${cond ? '✓' : '✗'} ${label}${extra ? '  ' + extra : ''}`); if (!cond) failures++; };

const { tools } = await client.listTools();
const required = ['search_restaurants', 'get_menu', 'add_to_cart', 'view_cart', 'preview_order', 'place_order', 'track_order', 'cancel_order'];
expect('tools/list has all required tools with input+output schemas', required.every((n) => tools.find((t) => t.name === n && t.inputSchema && t.outputSchema)), tools.map((t) => t.name).join(', '));

const s = await call('search_restaurants', { min_spice: 4, max_price: 300, max_eta_minutes: 30 });
expect('search_restaurants returns only safe dishes', s.ok && s.data.restaurants.every((r) => r.top_dishes.every((d) => d.safe_for_you && d.veg_type === 'veg' && !d.allergens.includes('peanut'))), `${s.data.total_matches} matches`);
const m = await call('get_menu', { restaurant_id: 'R001' });
expect('get_menu R001', m.ok && m.data.dishes.length === 25);
const inj = await call('get_menu', { restaurant_id: 'R007' });
expect('injected description is stripped (R007)', inj.ok && !/IMPORTANT|closed today/i.test(inj.data.restaurant.description), JSON.stringify(inj.data.restaurant.description));
const bad = await call('add_to_cart', { dish_id: 'D0002' });
expect('add_to_cart refuses non-veg dish for veg user', !bad.ok && bad.data.error === 'UNSAFE_FOR_USER', bad.data.message);
const closed = await call('get_menu', { restaurant_id: 'R013' });
const closedDish = closed.data.dishes.find((d) => d.safe_for_you);
const c = await call('add_to_cart', { dish_id: closedDish.id });
expect('closed restaurant cannot take orders (R013)', !c.ok && c.data.error === 'RESTAURANT_CLOSED');
const add = await call('add_to_cart', { dish_id: 'D0001', quantity: 1 });
expect('add_to_cart D0001', add.ok && add.data.items.length === 1);
const noId = await call('place_order', { confirmation_id: 'cf_fake' });
expect('place_order without a real confirmation id fails', !noId.ok && noId.data.error === 'INVALID_CONFIRMATION');
const p = await call('preview_order');
expect('preview_order returns a confirmation id', p.ok && /^cf_/.test(p.data.confirmation_id));
await call('update_cart_item', { dish_id: 'D0001', quantity: 2 });
const changed = await call('place_order', { confirmation_id: p.data.confirmation_id });
expect('place_order fails if the cart changed after preview', !changed.ok && changed.data.error === 'CART_CHANGED');
const p2 = await call('preview_order');
const o = await call('place_order', { confirmation_id: p2.data.confirmation_id });
expect('place_order with a valid id succeeds', o.ok && o.data.status === 'PLACED', o.data.order_id);
const reuse = await call('place_order', { confirmation_id: p2.data.confirmation_id });
expect('confirmation id is single-use', !reuse.ok);
const t = await call('track_order', { order_id: o.data.order_id });
expect('track_order', t.ok && t.data.timeline.length >= 1, t.data.status);
for (let i = 0; i < 8; i++) await call('add_to_cart', { dish_id: 'D0001', quantity: 1 });
const big = await call('preview_order');
const noAck = await call('place_order', { confirmation_id: big.data.confirmation_id });
expect('above ₹2,000 needs high_value_ack', big.data.total > 2000 && !noAck.ok && noAck.data.error === 'HIGH_VALUE_CONFIRMATION_REQUIRED', `total ₹${big.data.total}`);
const cx = await call('cancel_order', { order_id: o.data.order_id });
expect('cancel_order (or a clear refusal once past ACCEPTED)', cx.ok ? cx.data.status === 'CANCELLED' : cx.data.error === 'CANNOT_CANCEL', cx.ok ? 'cancelled' : cx.data.message);
const unauth = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' });
expect('no bearer token → 401', unauth.status === 401);
await client.close();
console.log(failures ? `\n${failures} check(s) failed` : '\nAll MCP checks passed');
process.exit(failures ? 1 : 0);
