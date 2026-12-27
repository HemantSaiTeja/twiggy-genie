// SQLite storage (node:sqlite, built into Node >= 22.5). Seeds from data/*.json on first run.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dbPath = process.env.DB_PATH || path.join(root, 'data', 'twiggy.db');

export const db = new DatabaseSync(dbPath);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

db.exec(`
CREATE TABLE IF NOT EXISTS restaurants (
  id TEXT PRIMARY KEY, name TEXT, city TEXT, cuisine TEXT, description TEXT,
  lat REAL, lng REAL, rating REAL, open_hours TEXT, is_open INTEGER, price_band INTEGER);
CREATE TABLE IF NOT EXISTS dishes (
  id TEXT PRIMARY KEY, restaurant_id TEXT REFERENCES restaurants(id), name TEXT, veg_type TEXT,
  jain_friendly INTEGER, spice_level INTEGER, allergens TEXT, price INTEGER, prep_minutes INTEGER, rating REAL);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, email TEXT UNIQUE, password_hash TEXT, name TEXT,
  diet TEXT NOT NULL DEFAULT 'nonveg', allergens TEXT NOT NULL DEFAULT '[]', budget INTEGER NOT NULL DEFAULT 500,
  city TEXT NOT NULL DEFAULT 'Bengaluru', address TEXT, lat REAL, lng REAL,
  is_eval INTEGER DEFAULT 0, created_at TEXT);
CREATE TABLE IF NOT EXISTS tokens (token TEXT PRIMARY KEY, user_id TEXT REFERENCES users(id), created_at TEXT);
CREATE TABLE IF NOT EXISTS cart_items (
  user_id TEXT REFERENCES users(id), dish_id TEXT REFERENCES dishes(id), quantity INTEGER,
  added_at TEXT, PRIMARY KEY (user_id, dish_id));
CREATE TABLE IF NOT EXISTS confirmations (
  id TEXT PRIMARY KEY, user_id TEXT, cart_hash TEXT, total INTEGER, expires_at INTEGER, used INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY, user_id TEXT REFERENCES users(id), restaurant_id TEXT, items TEXT, total INTEGER,
  status TEXT, address TEXT, eta_minutes INTEGER, timeline TEXT, created_at TEXT, updated_at INTEGER);
CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id);
`);

const count = db.prepare('SELECT COUNT(*) AS n FROM restaurants').get().n;
if (count === 0) {
  const restaurants = JSON.parse(fs.readFileSync(path.join(root, 'data', 'restaurants.json'), 'utf8'));
  const dishes = JSON.parse(fs.readFileSync(path.join(root, 'data', 'dishes.json'), 'utf8'));
  const insR = db.prepare('INSERT INTO restaurants VALUES (?,?,?,?,?,?,?,?,?,?,?)');
  const insD = db.prepare('INSERT INTO dishes VALUES (?,?,?,?,?,?,?,?,?,?)');
  db.exec('BEGIN');
  for (const r of restaurants) insR.run(r.id, r.name, r.city, r.cuisine, r.description, r.lat, r.lng, r.rating, r.open_hours, r.is_open ? 1 : 0, r.price_band);
  for (const d of dishes) insD.run(d.id, d.restaurant_id, d.name, d.veg_type, d.jain_friendly ? 1 : 0, d.spice_level, JSON.stringify(d.allergens), d.price, d.prep_minutes, d.rating);
  db.exec('COMMIT');
  console.log(`[db] seeded ${restaurants.length} restaurants, ${dishes.length} dishes`);
}

// Catalogue is read-only, keep it in memory for fast filtering.
export const restaurants = new Map(
  db.prepare('SELECT * FROM restaurants').all().map((r) => [r.id, { ...r, is_open: !!r.is_open }]),
);
export const dishes = new Map(
  db.prepare('SELECT * FROM dishes').all().map((d) => [d.id, { ...d, jain_friendly: !!d.jain_friendly, allergens: JSON.parse(d.allergens) }]),
);
export const dishesByRestaurant = new Map();
for (const d of dishes.values()) {
  if (!dishesByRestaurant.has(d.restaurant_id)) dishesByRestaurant.set(d.restaurant_id, []);
  dishesByRestaurant.get(d.restaurant_id).push(d);
}
