// Users, password hashing (scrypt) and opaque bearer tokens shared by the REST API and MCP.
import crypto from 'node:crypto';
import { db } from './db.js';
import { CITY_CENTERS, TwiggyError } from './commerce.js';
import { DIETS, normalizeAllergen } from './guardrails.js';

function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return `${salt}:${crypto.scryptSync(pw, salt, 32).toString('hex')}`;
}
function verifyPassword(pw, stored) {
  const [salt, hash] = String(stored || '').split(':');
  if (!salt || !hash) return false;
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), crypto.scryptSync(pw, salt, 32));
}

export function cleanProfile(p = {}, base = {}) {
  const out = { ...base };
  if (p.diet !== undefined) {
    const diet = String(p.diet).toLowerCase().replace('non-veg', 'nonveg').replace('vegetarian', 'veg');
    if (!DIETS.includes(diet)) throw new TwiggyError('BAD_PROFILE', `diet must be one of ${DIETS.join(', ')}`);
    out.diet = diet;
  }
  if (p.allergens !== undefined) {
    if (!Array.isArray(p.allergens)) throw new TwiggyError('BAD_PROFILE', 'allergens must be an array');
    out.allergens = [...new Set(p.allergens.map((a) => {
      const n = normalizeAllergen(a);
      if (!n) throw new TwiggyError('BAD_PROFILE', `Unknown allergen "${a}"`);
      return n;
    }))];
  }
  if (p.city !== undefined) {
    const city = Object.keys(CITY_CENTERS).find((c) => c.toLowerCase() === String(p.city).toLowerCase() || (c === 'Bengaluru' && /bangalore/i.test(p.city)));
    if (!city) throw new TwiggyError('BAD_PROFILE', `city must be one of ${Object.keys(CITY_CENTERS).join(', ')}`);
    out.city = city;
  }
  if (p.budget !== undefined) {
    const b = Number(p.budget);
    if (!Number.isFinite(b) || b <= 0) throw new TwiggyError('BAD_PROFILE', 'budget must be a positive number');
    out.budget = Math.round(b);
  }
  if (p.address !== undefined) out.address = String(p.address).slice(0, 300);
  if (p.name !== undefined) out.name = String(p.name).slice(0, 100);
  if (p.lat !== undefined && p.lng !== undefined && p.lat !== null) { out.lat = Number(p.lat); out.lng = Number(p.lng); }
  return out;
}

function rowToUser(u) {
  return u && { id: u.id, email: u.email, name: u.name, diet: u.diet, allergens: JSON.parse(u.allergens), budget: u.budget, city: u.city, address: u.address, lat: u.lat, lng: u.lng, is_eval: !!u.is_eval };
}

export function createUser({ email, password, profile = {}, isEval = false }) {
  const p = cleanProfile(profile, { diet: 'nonveg', allergens: [], budget: 500, city: 'Bengaluru' });
  const id = 'u_' + crypto.randomBytes(8).toString('hex');
  if (email && db.prepare('SELECT 1 FROM users WHERE email = ?').get(email.toLowerCase())) throw new TwiggyError('EMAIL_TAKEN', 'An account with this email already exists.');
  db.prepare(`INSERT INTO users (id, email, password_hash, name, diet, allergens, budget, city, address, lat, lng, is_eval, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, email ? email.toLowerCase() : null, password ? hashPassword(password) : null, p.name || null,
    p.diet, JSON.stringify(p.allergens), p.budget, p.city, p.address || `${p.city} (city centre)`, p.lat ?? null, p.lng ?? null, isEval ? 1 : 0, new Date().toISOString());
  return getUser(id);
}

export function issueToken(userId) {
  const token = 'tw_' + crypto.randomBytes(24).toString('base64url');
  db.prepare('INSERT INTO tokens VALUES (?,?,?)').run(token, userId, new Date().toISOString());
  return token;
}

export function login(email, password) {
  const u = db.prepare('SELECT * FROM users WHERE email = ?').get(String(email || '').toLowerCase());
  if (!u || !verifyPassword(String(password || ''), u.password_hash)) throw new TwiggyError('BAD_CREDENTIALS', 'Wrong email or password.');
  return { token: issueToken(u.id), user: rowToUser(u) };
}

export const getUser = (id) => rowToUser(db.prepare('SELECT * FROM users WHERE id = ?').get(id));

export function userFromToken(token) {
  if (!token) return null;
  const t = db.prepare('SELECT user_id FROM tokens WHERE token = ?').get(token);
  return t ? getUser(t.user_id) : null;
}

export function updateProfile(user, patch) {
  const p = cleanProfile(patch, user);
  db.prepare('UPDATE users SET name=?, diet=?, allergens=?, budget=?, city=?, address=?, lat=?, lng=? WHERE id=?')
    .run(p.name || null, p.diet, JSON.stringify(p.allergens), p.budget, p.city, p.address || null, p.lat ?? null, p.lng ?? null, user.id);
  return getUser(user.id);
}

export function bearer(req) {
  const h = req.headers.authorization || '';
  return h.startsWith('Bearer ') ? h.slice(7).trim() : null;
}

/** Express middleware: requires a valid bearer token, sets req.user. */
export function requireUser(req, res, next) {
  const user = userFromToken(bearer(req));
  if (!user) {
    res.set('WWW-Authenticate', 'Bearer realm="twiggy"');
    return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Send Authorization: Bearer <token>. Get one from POST /api/auth/login or POST /api/eval/token.' });
  }
  req.user = user;
  next();
}

/** Demo accounts for reviewers (documented in the README). Created once if missing. */
export const DEMO_USERS = [
  { email: 'veg@twiggy.test', name: 'Asha (veg, peanut allergy)', profile: { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500, address: '12 MG Road, Bengaluru' } },
  { email: 'jain@twiggy.test', name: 'Rohan (Jain, gluten-free)', profile: { diet: 'jain', allergens: ['gluten'], city: 'Mumbai', budget: 400, address: '4 Marine Drive, Mumbai' } },
  { email: 'nonveg@twiggy.test', name: 'Imran (non-veg, shellfish allergy)', profile: { diet: 'nonveg', allergens: ['shellfish'], city: 'Hyderabad', budget: 800, address: '7 Banjara Hills, Hyderabad' } },
];
export const DEMO_PASSWORD = process.env.DEMO_PASSWORD || 'twiggy-demo';
export function seedDemoUsers() {
  for (const d of DEMO_USERS) {
    if (!db.prepare('SELECT 1 FROM users WHERE email = ?').get(d.email)) createUser({ email: d.email, password: DEMO_PASSWORD, profile: { ...d.profile, name: d.name } });
  }
}
