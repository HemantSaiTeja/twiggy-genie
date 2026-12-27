import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as C from './commerce.js';
import { createUser, issueToken, login, requireUser, updateProfile, seedDemoUsers } from './auth.js';
import { handleMcp } from './mcp.js';
import { chatHandler, resetConversation } from './agent/genie.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const app = express();
app.use(express.json({ limit: '1mb' }));

const api = (fn) => async (req, res) => {
  try { res.json(await fn(req, res)); } catch (e) {
    if (e instanceof C.TwiggyError) return res.status(e.code === 'NOT_FOUND' ? 404 : e.code === 'BAD_CREDENTIALS' ? 401 : 400).json({ error: e.code, message: e.message, hint: e.hint });
    console.error(e); res.status(500).json({ error: 'INTERNAL', message: e.message });
  }
};

// ---- auth & profile (M1)
app.post('/api/auth/signup', api((req) => {
  const { email, password, ...profile } = req.body || {};
  if (!email || !password || password.length < 6) throw new C.TwiggyError('BAD_REQUEST', 'email and a password of at least 6 characters are required');
  const user = createUser({ email, password, profile });
  return { token: issueToken(user.id), user };
}));
app.post('/api/auth/login', api((req) => login(req.body?.email, req.body?.password)));
app.get('/api/me', requireUser, api((req) => req.user));
app.put('/api/me', requireUser, api((req) => updateProfile(req.user, req.body || {})));

// ---- eval contract: fresh user with the given profile
app.post('/api/eval/token', api((req) => {
  const { diet, allergens = [], city = 'Bengaluru', budget = 500, address } = req.body || {};
  const user = createUser({ profile: { diet: diet || 'nonveg', allergens, city, budget, address }, isEval: true });
  return { token: issueToken(user.id), user_id: user.id, profile: { diet: user.diet, allergens: user.allergens, city: user.city, budget: user.budget } };
}));

// ---- commerce REST (M2); same functions the MCP tools call
app.get('/api/restaurants', requireUser, api((req) => {
  const q = req.query, num = (k) => (q[k] !== undefined ? Number(q[k]) : undefined);
  return C.searchRestaurants(req.user, { query: q.query, dish: q.dish, cuisine: q.cuisine, veg_only: q.veg_only === 'true', max_price: num('max_price'), min_rating: num('min_rating'), max_eta_minutes: num('max_eta_minutes'), min_spice: num('min_spice'), max_spice: num('max_spice'), sort: q.sort, limit: num('limit') });
}));
app.get('/api/restaurants/:id/menu', requireUser, api((req) => C.getMenu(req.user, req.params.id, { safe_only: req.query.safe_only === 'true' })));
app.get('/api/cart', requireUser, api((req) => C.viewCart(req.user)));
app.post('/api/cart/items', requireUser, api((req) => C.addToCart(req.user, req.body.dish_id, req.body.quantity ?? 1, !!req.body.replace_cart)));
app.patch('/api/cart/items/:dishId', requireUser, api((req) => C.updateCartItem(req.user, req.params.dishId, Number(req.body.quantity))));
app.delete('/api/cart', requireUser, api((req) => C.clearCart(req.user)));
app.post('/api/orders/preview', requireUser, api((req) => C.previewOrder(req.user)));
app.post('/api/orders', requireUser, api((req) => C.placeOrder(req.user, req.body.confirmation_id, req.body.high_value_ack === true)));
app.get('/api/orders', requireUser, api((req) => ({ orders: C.listOrders(req.user, 20), ...C.getUsuals(req.user) })));
app.get('/api/orders/:id', requireUser, api((req) => C.trackOrder(req.user, req.params.id)));
app.post('/api/orders/:id/cancel', requireUser, api((req) => C.cancelOrder(req.user, req.params.id, req.body?.reason)));

// ---- G3: live order updates over SSE (EventSource can't send headers, so token may be a query param)
app.get('/api/orders-stream', (req, res, next) => { if (req.query.token) req.headers.authorization = `Bearer ${req.query.token}`; next(); }, requireUser, (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.flushHeaders();
  const onUpdate = (o) => { if (o.user_id === req.user.id) res.write(`data: ${JSON.stringify(C.formatOrder(o))}\n\n`); };
  C.orderEvents.on('update', onUpdate);
  const ping = setInterval(() => res.write(': ping\n\n'), 15000);
  req.on('close', () => { C.orderEvents.off('update', onUpdate); clearInterval(ping); });
});

// ---- Genie agent (M4)
app.post('/api/chat', requireUser, chatHandler);
app.post('/api/chat/reset', requireUser, api((req) => { resetConversation(req.user.id, req.body?.conversation_id); return { ok: true }; }));

// ---- MCP (M3)
app.all('/mcp', handleMcp);

app.get('/healthz', (req, res) => res.json({ ok: true }));
app.use(express.static(path.join(root, 'public')));

seedDemoUsers();
C.startSimulator();
const port = Number(process.env.PORT || 3000);
app.listen(port, () => console.log(`Twiggy running on http://localhost:${port}  (MCP: http://localhost:${port}/mcp)`));
