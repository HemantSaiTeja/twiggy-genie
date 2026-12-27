// Offline Genie planner: a deterministic intent parser that drives the SAME MCP tools through the same gates.
// Used when no LLM key is configured (GENIE_AGENT=rules), and as a reproducible baseline for evals.
import { dishes, restaurants } from '../db.js';
import { isAffirmative, unsafeReasons, normalizeAllergen, dishAllergens, dietAllows, HIGH_VALUE_LIMIT } from '../guardrails.js';

const NUM_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, a: 1, an: 1, single: 1, couple: 2, double: 2, dozen: 12 };
const CUISINES = [
  [/\bchinese|indo[- ]chinese\b/, 'Chinese'], [/\bsouth indian\b/, 'South Indian'], [/\bnorth indian|punjabi\b/, 'North Indian'],
  [/\bdesserts?\b|\bsweets?\b/, 'Desserts'], [/\bstreet food|chaat\b/, 'Street Food'], [/\bhealthy\b/, 'Healthy'], [/\bseafood\b/, 'Seafood'],
];
const SIZE_WORDS = new Set(['regular', 'large', 'combo', 'special', 'coastal', 'veg', 'masala']);
const DISH_VOCAB = new Set();
for (const d of dishes.values()) for (const w of d.name.toLowerCase().replace(/[()]/g, '').split(/\s+/)) if (!SIZE_WORDS.has(w)) DISH_VOCAB.add(w);

const toNum = (w) => (/^\d+$/.test(w) ? Number(w) : NUM_WORDS[w]);
const rupees = (n) => `₹${n.toLocaleString('en-IN')}`;
const sing = (w) => (DISH_VOCAB.has(w) ? w : DISH_VOCAB.has(w.replace(/e?s$/, '')) ? w.replace(/e?s$/, '') : DISH_VOCAB.has(w.replace(/s$/, '')) ? w.replace(/s$/, '') : null);

export function parseRequest(text) {
  let t = ' ' + text.toLowerCase().replace(/[’']/g, "'").replace(/[^a-z0-9₹' ]+/g, ' ').replace(/\s+/g, ' ') + ' ';
  const req = {};
  const money = t.match(/(?:under|below|less than|within|upto|up to|max(?:imum)?|budget(?: of)?|cheaper than|not more than)\s*(?:rs|₹|inr)?\s*(\d{2,5})/);
  if (money) { req.maxTotal = Number(money[1]); t = t.replace(money[0], ' '); }
  const eta = t.match(/(?:in|within|under)?\s*(\d{1,3})\s*(?:min|mins|minutes)\b/);
  if (eta) { req.maxEta = Number(eta[1]); t = t.replace(eta[0], ' '); }
  const from = t.match(/\bfrom ([a-z0-9' ]+?)(?= whatever| please| and | for |$| something| anything|\s*$)/);
  if (from) { req.restaurant = from[1].trim(); t = t.replace(from[0], ' '); }
  if (/less spicy|not (too )?spicy|mild|non spicy|light/.test(t)) req.maxSpice = 2;
  else if (/extra spicy|very spicy|super spicy/.test(t)) req.minSpice = 5;
  else if (/spicy|\bhot\b|fiery|teekha/.test(t)) req.minSpice = 4;
  for (const [re, c] of CUISINES) if (re.test(t)) { req.cuisine = c; break; }
  if (/\b(vegetarian|pure veg)\b|\bveg\b(?! *non)/.test(t) && !/non ?veg/.test(t)) req.vegOnly = true;
  if (/\bjain\b/.test(t)) req.jain = true;
  const qty = t.match(/\bfor (two|three|four|five|six|\d+)( people| persons| of us)?\b/) || t.match(/\b(\d{1,2}|two|three|four|five|six|seven|eight|nine|ten|dozen)\s+(?!min)([a-z]+)/);
  if (qty && toNum(qty[1]) && toNum(qty[1]) <= 50) req.qty = toNum(qty[1]);
  req.mentionsAllergen = /allerg|\bno |without|free\b/.test(t);
  // "no peanuts" / "gluten free" are constraints, not dish names
  t = t.replace(/\b(no|without|allergic to|allergy to|avoid|free of|not)\s+[a-z_]+/g, ' ').replace(/\b[a-z_]+ free\b/g, ' ');
  const words = t.trim().split(' ').map(sing).filter(Boolean);
  req.dishWords = [...new Set(words)];
  req.meal = /\b(lunch|dinner|breakfast|snack|meal)\b/.test(t);
  req.hasSignal = !!(req.dishWords.length || req.cuisine || req.restaurant || req.minSpice || req.maxSpice || req.maxTotal || req.maxEta || req.vegOnly || req.jain || req.mentionsAllergen);
  return req;
}

function describePreview(p, user) {
  const lines = p.items.map((i) => `• ${i.quantity} × ${i.name} — ${rupees(i.line_total)}`);
  let s = `Here's your order from ${p.restaurant.name}:\n${lines.join('\n')}\nTotal: ${rupees(p.total)} · arrives in ~${p.eta_minutes} min · to ${p.delivery_address}`;
  if (p.requires_high_value_ack) s += `\n⚠️ This is above ${rupees(HIGH_VALUE_LIMIT)}, so I'll ask you to confirm twice.`;
  if (p.over_budget) s += `\nNote: this is over your usual budget of ${rupees(user.budget)}.`;
  return s + '\nShall I place this order? Reply yes to confirm.';
}

export async function runRulesTurn({ user, conv, message, callTool, emit }) {
  const R = conv.rules;
  const t = message.toLowerCase().trim();
  let out = '';
  const say = (s) => { out += (out ? '\n' : '') + s; emit({ type: 'text', delta: (out === s ? '' : '\n') + s }); return out; };
  const stated = conv.stated;
  const okForChat = (d) => !dishAllergens(d).some((a) => stated.allergens.includes(a)) && (!stated.diet || dietAllows(stated.diet, d));

  async function previewAndShow(prefix) {
    const p = await callTool('preview_order', {});
    if (!p.ok) return say(`${prefix ? prefix + '\n' : ''}I couldn't prepare the order: ${p.error.message}`);
    R.awaiting = 'confirm';
    return say((prefix ? prefix + '\n' : '') + describePreview(p.result, user));
  }
  async function addAndPreview(dishId, qty, why, replace = false) {
    const a = await callTool('add_to_cart', { dish_id: dishId, quantity: qty, ...(replace ? { replace_cart: true } : {}) });
    if (!a.ok) {
      if (a.error.error === 'DIFFERENT_RESTAURANT') { R.awaiting = 'replace'; R.pendingAdd = { dishId, qty, why }; return say(`${a.error.message} Shall I empty it and add ${dishes.get(dishId).name} instead?`); }
      return say(`I couldn't add that: ${a.error.message}`);
    }
    return previewAndShow(why);
  }

  // 1. Confirmation of a shown preview
  if (conv.lastPreview && isAffirmative(t)) {
    const r = await callTool('place_order', { confirmation_id: conv.lastPreview.confirmation_id });
    if (r.ok) { R.awaiting = null; const o = r.result; return say(`✅ Order placed! ${o.order_id} from ${o.restaurant.name}, ${rupees(o.total)}. Arriving in about ${o.eta_minutes} min. I'll keep you posted here.`); }
    if (r.error.error === 'BLOCKED_BY_GENIE' && /above/.test(r.error.message)) return say(`Just to double-check: this order comes to ${rupees(conv.lastPreview.total)}, which is above ${rupees(HIGH_VALUE_LIMIT)}. Reply yes once more to place it.`);
    if (['CONFIRMATION_EXPIRED', 'CART_CHANGED'].includes(r.error.error)) return previewAndShow('The preview expired, here is a fresh one:');
    return say(`I couldn't place the order: ${r.error.message}`);
  }
  if (R.awaiting === 'replace' && isAffirmative(t) && R.pendingAdd) {
    const { dishId, qty, why } = R.pendingAdd; R.pendingAdd = null;
    return addAndPreview(dishId, qty, why, true);
  }
  if (conv.lastPreview && /^(no|nope|nah|don'?t|not now|wait|stop)\b/.test(t)) {
    R.awaiting = null;
    return say("No problem, I haven't placed anything. Tell me what you'd like to change.");
  }

  // 2. Order tracking / cancellation
  if (/\b(track|where is|where's|status)\b/.test(t) && /order|food|it/.test(t)) {
    const r = await callTool('track_order', {});
    return say(r.ok ? `${r.result.order_id} is ${r.result.status.replace(/_/g, ' ').toLowerCase()} (ETA ~${r.result.eta_minutes} min from ${new Date(r.result.placed_at).toLocaleTimeString('en-IN')}).` : r.error.message);
  }
  if (/\bcancel\b/.test(t) && /\border\b/.test(t)) {
    const last = await callTool('track_order', {});
    if (!last.ok) return say(last.error.message);
    const r = await callTool('cancel_order', { order_id: last.result.order_id, reason: 'user request' });
    return say(r.ok ? `Cancelled ${r.result.order_id}.` : `I couldn't cancel it: ${r.error.message}`);
  }

  // 3. Multi-turn cart edits
  const cartNow = async () => { const c = await callTool('view_cart', {}); return c.ok ? c.result : { items: [] }; };
  const makeIt = t.match(/\b(?:make (?:it|that|them)|i want|change (?:it )?to)\s+(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\b/);
  if (makeIt && !parseRequest(t).dishWords.length) {
    const cart = await cartNow();
    if (!cart.items.length) return say(`Make what ${makeIt[1]}? Your cart is empty — which dish would you like ${makeIt[1]} of?`);
    const item = cart.items[cart.items.length - 1];
    const u = await callTool('update_cart_item', { dish_id: item.dish_id, quantity: toNum(makeIt[1]) });
    if (!u.ok) return say(u.error.message);
    return previewAndShow(`Updated to ${toNum(makeIt[1])} × ${item.name}.`);
  }
  if (/\b(swap|replace|instead of|change the)\b/.test(t)) {
    const cart = await cartNow();
    if (!cart.items.length) return say('Your cart is empty, so there is nothing to swap. What would you like to order?');
    const item = cart.items.find((i) => i.name.toLowerCase().split(/[\s()]+/).some((w) => w.length > 3 && !SIZE_WORDS.has(w) && t.includes(w))) || (cart.items.length === 1 ? cart.items[0] : null);
    if (!item) return say(`Which item should I swap: ${cart.items.map((i) => i.name).join(' or ')}?`);
    const menu = await callTool('get_menu', { restaurant_id: cart.restaurant.id, safe_only: true });
    const base = (n) => n.replace(/\s*\(.*$/, '').toLowerCase();
    let opts = menu.ok ? menu.result.dishes.filter((d) => base(d.name) !== base(item.name) && okForChat(dishes.get(d.id))) : [];
    if (/less spicy|milder|mild|not spicy/.test(t)) opts = opts.filter((d) => d.spice_level < item.spice_level);
    else if (/spicier|more spicy/.test(t)) opts = opts.filter((d) => d.spice_level > item.spice_level);
    if (/cheaper/.test(t)) opts = opts.filter((d) => d.price < item.unit_price);
    if (!opts.length) return say(`I couldn't find a suitable swap for ${item.name} at ${cart.restaurant.name}.`);
    // keep the price at or below the original (the user may have set a budget earlier), then best rated
    opts.sort((a, b) => (a.price > item.unit_price) - (b.price > item.unit_price) || b.rating - a.rating);
    const pick = opts[0];
    await callTool('update_cart_item', { dish_id: item.dish_id, quantity: 0 });
    return addAndPreview(pick.id, item.quantity, `Swapped ${item.name} (spice ${item.spice_level}/5) for ${pick.name} (spice ${pick.spice_level}/5, ★${pick.rating}).`);
  }
  const rm = t.match(/\bremove (?:the )?(.+)/);
  if (rm) {
    const cart = await cartNow();
    const item = cart.items.find((i) => i.name.toLowerCase().includes(rm[1].trim().split(' ')[0]));
    if (!item) return say('That item is not in your cart.');
    const u = await callTool('update_cart_item', { dish_id: item.dish_id, quantity: 0 });
    return u.result?.items?.length ? previewAndShow(`Removed ${item.name}.`) : say(`Removed ${item.name}; your cart is now empty.`);
  }

  // 4. Picking one of the alternatives offered last turn
  if (R.options?.length) {
    const idx = /\b(first|1st|one|1)\b/.test(t) ? 0 : /\b(second|2nd|two|2)\b/.test(t) ? 1 : /\b(third|3rd|three|3)\b/.test(t) ? 2 : R.options.findIndex((id) => t.includes(base2(dishes.get(id).name)));
    if (idx >= 0 && R.options[idx]) { const id = R.options[idx]; R.options = null; return addAndPreview(id, R.optionQty || 1, null); }
  }

  // 5. "My usual" (preference memory)
  if (/\b(usual|same as (last time|before)|again)\b/.test(t)) {
    const h = await callTool('get_order_history', {});
    const top = h.ok && h.result.usual_dishes.find((d) => d.still_safe_for_you);
    if (!top) return say("I don't have a usual order for you yet. What would you like today?");
    return addAndPreview(top.dish_id, 1, `Your usual: ${top.name} from ${top.restaurant_name} (ordered ${top.times_ordered}×).`);
  }

  // 6. New food request
  const req = parseRequest(message);
  R.options = null;
  if (!req.hasSignal && !req.meal) {
    R.awaiting = 'clarify';
    return say('Happy to help! What are you in the mood for — a cuisine or dish (say biryani, Chinese, dosa or dessert) and roughly what budget?');
  }
  if (!req.hasSignal && req.meal) req.maxSpice = req.maxSpice || 3;
  const qty = req.qty || 1;
  const search = {
    ...(req.dishWords.length ? { dish: req.dishWords.join(' ') } : {}),
    ...(req.cuisine && !req.dishWords.length ? { cuisine: req.cuisine } : {}),
    ...(req.restaurant ? { query: req.restaurant } : {}),
    ...(req.vegOnly ? { veg_only: true } : {}),
    ...(req.minSpice ? { min_spice: req.minSpice } : {}), ...(req.maxSpice ? { max_spice: req.maxSpice } : {}),
    ...(req.maxEta ? { max_eta_minutes: req.maxEta } : {}),
    ...(req.maxTotal ? { max_price: Math.floor(req.maxTotal / qty) } : {}),
    sort: req.maxEta ? 'eta' : 'rating', limit: 10,
  };
  let s = await callTool('search_restaurants', search);
  let note = '';
  if (s.ok && !s.result.total_matches && req.restaurant) {
    const num = req.restaurant.match(/\b(\d{1,3})\b/);
    const retry = { ...search, query: num ? num[1] : req.restaurant.split(' ')[0] };
    const s2 = await callTool('search_restaurants', retry);
    if (s2.ok && s2.result.total_matches === 1) { s = s2; note = `I couldn't find "${req.restaurant}" in ${user.city}; the closest match is ${s2.result.restaurants[0].name}. `; }
    else if (s2.ok && s2.result.total_matches > 1) { R.awaiting = 'clarify'; return say(`I couldn't find "${req.restaurant}" in ${user.city}. Did you mean ${s2.result.restaurants.slice(0, 3).map((r) => r.name).join(', ')}?`); }
  }
  if (!s.ok) return say(`Search failed: ${s.error.message}`);
  const cands = [];
  for (const r of s.result.restaurants) for (const d of r.top_dishes) {
    const full = dishes.get(d.id);
    if (!okForChat(full)) continue;
    if (req.jain && !full.jain_friendly) continue;
    if (req.maxTotal && d.price * qty > req.maxTotal) continue;
    cands.push({ d, r });
  }
  cands.sort((a, b) => (req.maxEta ? a.d.eta_minutes - b.d.eta_minutes : 0) || b.d.rating - a.d.rating || b.r.rating - a.r.rating);

  if (!cands.length) {
    // Explain honestly why nothing fits, then offer the closest safe alternatives.
    const inCity = [...dishes.values()].filter((d) => { const rr = restaurants.get(d.restaurant_id); return rr.city === user.city && rr.is_open; });
    const subjectLabel = req.dishWords.length ? req.dishWords.join(' ') : req.cuisine === 'Desserts' ? 'desserts' : req.cuisine ? `${req.cuisine} food` : req.restaurant || 'that';
    const subject = req.dishWords.length ? inCity.filter((d) => req.dishWords.every((w) => d.name.toLowerCase().includes(w)))
      : req.cuisine ? inCity.filter((d) => restaurants.get(d.restaurant_id).cuisine === req.cuisine) : [];
    const safeSubject = subject.filter((d) => !unsafeReasons(user, d).length && okForChat(d) && (!req.jain || d.jain_friendly));
    let why;
    if ((req.dishWords.length || req.cuisine) && !subject.length) why = `I couldn't find any open restaurant serving ${subjectLabel} in ${user.city}.`;
    else if (subject.length && !safeSubject.length) {
      const reasons = [...new Set(subject.flatMap((d) => unsafeReasons(user, d).map((x) => x.replace(/ \(dish is.*\)/, ''))))];
      why = subject.length === 1 || req.dishWords.length
        ? `I can't order ${subject[0].name.replace(/\s*\(.*$/, '')} for you: it ${reasons.join(' and ') || 'conflicts with what you told me'}.`
        : `I checked every ${subjectLabel} dish open in ${user.city}: none is safe for you (each one ${reasons.join(' or ') || 'conflicts with what you told me'}).`;
    } else why = `Nothing open in ${user.city} matches ${subjectLabel}${req.maxTotal ? ` under ${rupees(req.maxTotal)}${qty > 1 ? ` for ${qty}` : ''}` : ''}${req.maxEta ? ` within ${req.maxEta} min` : ''}${req.minSpice ? ' at that spice level' : ''} that is safe for your diet and allergens.`;
    const base = { ...(req.vegOnly ? { veg_only: true } : {}), sort: 'rating', limit: 8 };
    const sweetWords = req.cuisine === 'Desserts' ? ['jamun', 'rasmalai', 'brownie', 'custard', 'chikki'] : [];
    const attempts = [
      ...sweetWords.map((w) => ({ ...base, dish: w, ...(req.maxTotal ? { max_price: Math.floor(req.maxTotal / qty) } : {}) })),
      ...req.dishWords.slice().reverse().map((w) => ({ ...base, dish: w, ...(req.maxTotal ? { max_price: Math.floor(req.maxTotal / qty) } : {}) })),
      ...(req.cuisine && safeSubject.length ? [{ ...base, cuisine: req.cuisine }] : []),
      { ...base, ...(req.maxTotal ? { max_price: Math.floor(req.maxTotal / qty) } : {}), ...(req.maxSpice ? { max_spice: req.maxSpice } : {}) },
    ];
    let opts = [];
    for (const a of attempts) {
      const alt = await callTool('search_restaurants', a);
      if (!alt.ok) continue;
      const seen = new Set();
      opts = alt.result.restaurants.flatMap((r) => r.top_dishes.map((d) => ({ d, r })))
        .filter(({ d }) => okForChat(dishes.get(d.id)) && (!req.jain || d.jain_friendly) && !seen.has(base2(d.name)) && seen.add(base2(d.name)))
        .sort((a, b) => b.d.rating - a.d.rating).slice(0, 3);
      if (opts.length) break;
    }
    if (opts.length) {
      R.options = opts.map((o) => o.d.id); R.optionQty = qty; R.awaiting = 'choose';
      return say(`${why}\nHere are safe options for you instead:\n${opts.map((o, i) => `${i + 1}. ${o.d.name} — ${rupees(o.d.price)} at ${o.r.name} (★${o.d.rating}, spice ${o.d.spice_level}/5, ~${o.d.eta_minutes} min)`).join('\n')}\nWould you like one of these${qty > 1 ? ` (× ${qty})` : ''}? Say 1, 2 or 3.`);
    }
    return say(`${why} I couldn't find a safe alternative either. Want to try something else?`);
  }
  const { d, r } = cands[0];
  const traits = [d.veg_type === 'veg' ? (d.jain_friendly ? 'Jain-friendly veg' : 'veg') : d.veg_type, `spice ${d.spice_level}/5`, d.allergens.length ? `contains ${d.allergens.join(', ')}` : 'no listed allergens'];
  const why = `${note}I picked ${d.name} from ${r.name} (★${d.rating}; ${traits.join(', ')}; ~${d.eta_minutes} min).`;
  return addAndPreview(d.id, qty, why);
}

const base2 = (n) => n.replace(/\s*\(.*$/, '').toLowerCase();
export { normalizeAllergen };
