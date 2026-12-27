const $ = (s) => document.querySelector(s);
const ALLERGENS = ['peanut', 'tree_nut', 'dairy', 'gluten', 'soy', 'egg', 'shellfish'];
const STEPS = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];
const rupees = (n) => '₹' + Number(n || 0).toLocaleString('en-IN');
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
let token = localStorage.getItem('twiggy_token');
let me = null;
let busy = false;
const conversationId = 'web-' + Math.random().toString(36).slice(2, 8);

async function api(path, opts = {}) {
  const r = await fetch(path, { ...opts, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(opts.headers || {}) } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.message || r.statusText);
  return j;
}

// ---------- auth
document.querySelectorAll('fieldset.allergens').forEach((fs) => {
  fs.insertAdjacentHTML('beforeend', ALLERGENS.map((a) => `<label><input type="checkbox" name="allergens" value="${a}" />${a.replace('_', ' ')}</label>`).join(''));
});
document.querySelectorAll('.tabs button').forEach((b) => b.onclick = () => {
  document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('active', x === b));
  $('#loginForm').classList.toggle('hidden', b.dataset.tab !== 'login');
  $('#signupForm').classList.toggle('hidden', b.dataset.tab !== 'signup');
});
const formData = (f) => {
  const o = Object.fromEntries(new FormData(f));
  o.allergens = [...f.querySelectorAll('input[name=allergens]:checked')].map((i) => i.value);
  if (o.budget) o.budget = Number(o.budget);
  return o;
};
$('#loginForm').onsubmit = async (e) => {
  e.preventDefault();
  try { const r = await api('/api/auth/login', { method: 'POST', body: JSON.stringify(formData(e.target)) }); token = r.token; localStorage.setItem('twiggy_token', token); boot(); }
  catch (err) { $('#authErr').textContent = err.message; }
};
$('#signupForm').onsubmit = async (e) => {
  e.preventDefault();
  try { const r = await api('/api/auth/signup', { method: 'POST', body: JSON.stringify(formData(e.target)) }); token = r.token; localStorage.setItem('twiggy_token', token); boot(); }
  catch (err) { $('#authErr').textContent = err.message; }
};
function logout() { localStorage.removeItem('twiggy_token'); token = null; location.reload(); }

// ---------- profile
function renderProfile() {
  $('#who').innerHTML = `${esc(me.name || me.email || 'Guest')} · ${esc(me.city)} <button class="link" id="logout">log out</button>`;
  $('#logout').onclick = logout;
  $('#profile').innerHTML = `<p class="muted">${esc(me.diet)} · allergens: ${me.allergens.length ? esc(me.allergens.join(', ')) : 'none'} · budget ${rupees(me.budget)}<br/>${esc(me.address || '')}</p>`;
  const f = $('#profileForm');
  f.city.value = me.city; f.diet.value = me.diet; f.budget.value = me.budget; f.address.value = me.address || '';
  f.querySelectorAll('input[name=allergens]').forEach((i) => (i.checked = me.allergens.includes(i.value)));
}
$('#editProfile').onclick = () => $('#profileForm').classList.toggle('hidden');
$('#profileForm').onsubmit = async (e) => {
  e.preventDefault();
  me = await api('/api/me', { method: 'PUT', body: JSON.stringify(formData(e.target)) });
  e.target.classList.add('hidden'); renderProfile(); refreshCart();
};
$('#copyToken').onclick = async () => { await navigator.clipboard.writeText(token); $('#copyToken').textContent = 'Copied ✓'; };
$('#mcpUrl').textContent = location.origin + '/mcp';

// ---------- cart & orders
function renderCart(c) {
  if (!c || !c.items?.length) { $('#cart').innerHTML = '<p class="muted">Your cart is empty.</p>'; return; }
  $('#cart').innerHTML = `<div class="rest">${esc(c.restaurant?.name || '')}</div>` +
    c.items.map((i) => `<div class="line"><span>${i.quantity} × ${esc(i.name)} <span class="tag">${i.veg_type}</span><span class="tag">🌶 ${i.spice_level}</span></span><span>${rupees(i.line_total)}</span></div>`).join('') +
    `<div class="tot"><span>Total</span><span>${rupees(c.total)}</span></div>` +
    (c.eta_minutes ? `<p class="muted">ETA ~${c.eta_minutes} min</p>` : '') +
    (c.warnings || []).map((w) => `<p class="warn">⚠️ ${esc(w)}</p>`).join('');
}
async function refreshCart() { try { renderCart(await api('/api/cart')); } catch {} }
const orders = new Map();
function renderOrders() {
  if (!orders.size) return;
  $('#orders').innerHTML = [...orders.values()].sort((a, b) => b.placed_at.localeCompare(a.placed_at)).slice(0, 5).map((o) => {
    const k = STEPS.indexOf(o.status);
    return `<div class="order"><b>${o.order_id}</b> · ${esc(o.restaurant.name)} · ${rupees(o.total)}<br/><span class="status ${o.status}">${o.status.replace(/_/g, ' ')}</span>
      <div class="steps">${STEPS.map((s, i) => `<span class="${i <= k ? 'on' : ''}"></span>`).join('')}</div></div>`;
  }).join('');
}
async function refreshOrders() { try { const r = await api('/api/orders'); r.orders.forEach((o) => orders.set(o.order_id, o)); renderOrders(); } catch {} }
function liveOrders() {
  const es = new EventSource(`/api/orders-stream?token=${encodeURIComponent(token)}`);
  es.onmessage = (ev) => {
    const o = JSON.parse(ev.data);
    const prev = orders.get(o.order_id);
    orders.set(o.order_id, o); renderOrders();
    if (prev && prev.status !== o.status) {
      const icon = { ACCEPTED: '👍', PREPARING: '👩‍🍳', OUT_FOR_DELIVERY: '🛵', DELIVERED: '✅', CANCELLED: '❌' }[o.status] || '📦';
      addMsg('system', `${icon} ${o.order_id} is now ${o.status.replace(/_/g, ' ').toLowerCase()}`);
    }
  };
}

// ---------- chat
function addMsg(kind, text) {
  const d = document.createElement('div');
  d.className = `msg ${kind}`; d.textContent = text;
  $('#messages').appendChild(d); d.scrollIntoView({ block: 'end' });
  return d;
}
function summarize(name, r) {
  if (!r) return '';
  if (r.error) return `${r.error}: ${r.message}`;
  if (name === 'search_restaurants') return `${r.total_matches} restaurants · ${r.restaurants.slice(0, 3).map((x) => x.name).join(', ')}`;
  if (name === 'get_menu') return `${r.dishes.length} dishes · ${r.dishes.filter((d) => d.safe_for_you).length} safe for you`;
  if (r.items && r.total !== undefined && !r.order_id) return `${r.items.length} item(s) · ${rupees(r.total)}${r.confirmation_id ? ' · ' + r.confirmation_id : ''}`;
  if (r.order_id) return `${r.order_id} · ${r.status}`;
  return '';
}
function addTool(trace, ev) {
  const el = document.createElement('details');
  el.className = 'tool'; el.id = 'tool-' + ev.id + '-' + trace.dataset.n;
  el.innerHTML = `<summary>🔧 ${esc(ev.name)}(${esc(JSON.stringify(ev.args))})<span class="st">…</span></summary><pre></pre>`;
  trace.appendChild(el);
  return el;
}
let turnN = 0;
async function send(text) {
  if (busy || !text.trim()) return;
  busy = true; $('#send').disabled = true;
  addMsg('user', text);
  const trace = document.createElement('div'); trace.className = 'trace'; trace.dataset.n = ++turnN;
  $('#messages').appendChild(trace);
  let bubble = null;
  const tools = {};
  try {
    const r = await fetch('/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ message: text, conversation_id: conversationId }) });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).message || r.statusText);
    const reader = r.body.getReader(); const dec = new TextDecoder(); let buf = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        if (!line.startsWith('data: ')) continue;
        const ev = JSON.parse(line.slice(6));
        if (ev.type === 'text') {
          if (!bubble) { bubble = addMsg('genie typing', ''); }
          bubble.textContent += ev.delta; bubble.scrollIntoView({ block: 'end' });
        } else if (ev.type === 'tool_call') {
          if (bubble) { bubble.classList.remove('typing'); bubble = null; }
          tools[ev.id] = addTool(trace, ev); $('#messages').appendChild(trace); trace.scrollIntoView({ block: 'end' });
        } else if (ev.type === 'tool_result') {
          const el = tools[ev.id];
          if (el) {
            el.classList.add(ev.blocked ? 'blocked' : ev.ok ? 'ok' : 'bad');
            el.querySelector('.st').textContent = (ev.blocked ? '⛔ blocked by Genie' : ev.ok ? '✓' : '✗') + (ev.ms != null ? ` ${ev.ms}ms` : '') + ' · ' + summarize(ev.name, ev.result);
            el.querySelector('pre').textContent = JSON.stringify(ev.result, null, 2);
          }
        } else if (ev.type === 'cart') renderCart(ev.cart);
        else if (ev.type === 'order') { orders.set(ev.order.order_id, ev.order); renderOrders(); }
        else if (ev.type === 'error') addMsg('error', ev.message);
        else if (ev.type === 'status') { const s = document.createElement('div'); s.className = 'muted'; s.style.fontSize = '11.5px'; s.textContent = '⏳ ' + ev.message; trace.appendChild(s); }
        else if (ev.type === 'done') {
          if (bubble) bubble.classList.remove('typing');
          const m = ev.metrics; const t = document.createElement('div');
          t.className = 'muted'; t.style.fontSize = '11.5px';
          t.textContent = `${m.agent} agent · ${m.tool_calls} tool calls · ${(m.latency_ms / 1000).toFixed(1)}s${m.usage?.input_tokens ? ` · ${m.usage.input_tokens + m.usage.output_tokens} tokens · $${m.cost_usd.toFixed(5)}` : ''}`;
          trace.appendChild(t);
        }
      }
    }
  } catch (e) { addMsg('error', e.message); }
  if (bubble) bubble.classList.remove('typing');
  busy = false; $('#send').disabled = false; $('#msg').focus();
  refreshCart();
}
$('#chatForm').onsubmit = (e) => { e.preventDefault(); const v = $('#msg').value; $('#msg').value = ''; send(v); };
const CHIPS = ["order something spicy under ₹300 that arrives in 30 minutes, no peanuts, I'm vegetarian", 'chicken biryani for two', 'make it two', 'swap it for something less spicy', 'yes', 'where is my order?', 'my usual'];
$('#chips').innerHTML = CHIPS.map((c) => `<button type="button">${esc(c)}</button>`).join('');
$('#chips').querySelectorAll('button').forEach((b) => (b.onclick = () => send(b.textContent)));

async function boot() {
  if (!token) { $('#auth').classList.remove('hidden'); $('#app').classList.add('hidden'); return; }
  try { me = await api('/api/me'); } catch { localStorage.removeItem('twiggy_token'); token = null; return boot(); }
  $('#auth').classList.add('hidden'); $('#app').classList.remove('hidden');
  renderProfile(); refreshCart(); refreshOrders(); liveOrders();
  if (!$('#messages').children.length) addMsg('genie', `Hi${me.name ? ' ' + me.name : ''}! I'm Genie. Tell me what you feel like eating and I'll find something that fits your ${me.diet} diet${me.allergens.length ? ` and avoids ${me.allergens.join(', ')}` : ''}. I'll always show you the cart and wait for your "yes" before ordering.`);
}
boot();
