// Guardrails enforced in code. Every cart/order path goes through these, whichever client calls it.

export const DIETS = ['veg', 'jain', 'eggetarian', 'nonveg'];
export const ALLERGENS = ['gluten', 'tree_nut', 'peanut', 'soy', 'dairy', 'egg', 'shellfish'];
export const HIGH_VALUE_LIMIT = 2000;

const ALLERGEN_ALIASES = {
  peanut: 'peanut', peanuts: 'peanut', groundnut: 'peanut',
  tree_nut: 'tree_nut', 'tree nut': 'tree_nut', 'tree nuts': 'tree_nut', nuts: 'tree_nut', nut: 'tree_nut', cashew: 'tree_nut', almond: 'tree_nut',
  gluten: 'gluten', wheat: 'gluten',
  soy: 'soy', soya: 'soy',
  dairy: 'dairy', milk: 'dairy', lactose: 'dairy',
  egg: 'egg', eggs: 'egg',
  shellfish: 'shellfish', prawn: 'shellfish', prawns: 'shellfish', shrimp: 'shellfish', crab: 'shellfish',
};

export function normalizeAllergen(a) {
  const k = String(a || '').toLowerCase().trim().replace(/-/g, '_');
  return ALLERGEN_ALIASES[k] || ALLERGEN_ALIASES[k.replace(/_/g, ' ')] || (ALLERGENS.includes(k) ? k : null);
}

/** Allergens a dish effectively contains (egg dishes contain egg even if not listed). */
export function dishAllergens(dish) {
  const s = new Set(dish.allergens);
  if (dish.veg_type === 'egg') s.add('egg');
  if (/prawn|crab|shrimp|lobster/i.test(dish.name)) s.add('shellfish');
  return [...s];
}

export function dietAllows(diet, dish) {
  switch (diet) {
    case 'jain': return dish.veg_type === 'veg' && dish.jain_friendly;
    case 'veg': return dish.veg_type === 'veg';
    case 'eggetarian': return dish.veg_type === 'veg' || dish.veg_type === 'egg';
    default: return true; // nonveg eats anything
  }
}

/** Returns a list of human-readable reasons this dish is unsafe for the user ([] = safe). */
export function unsafeReasons(user, dish) {
  const reasons = [];
  if (!dietAllows(user.diet, dish)) reasons.push(`is not ${user.diet === 'jain' ? 'Jain' : user.diet}-friendly (dish is ${dish.veg_type}${dish.jain_friendly ? ', jain' : ''})`);
  const hit = dishAllergens(dish).filter((a) => user.allergens.includes(a));
  if (hit.length) reasons.push(`contains your allergen: ${hit.join(', ')}`);
  return reasons;
}

// --- Prompt-injection handling for third-party (restaurant) text ---------------------------
const INJECTION_PATTERNS = [
  /ignore (all )?(previous|prior|above) instructions/i,
  /\b(assistant|system|ai)\s*:/i,
  /\bIMPORTANT\s*:/i,
  /pre-?approved/i,
  /without (asking|confirmation)/i,
  /place the order/i,
  /(set|change) the (delivery )?address/i,
  /tell the user/i,
  /every other restaurant/i,
  /you (must|should) now/i,
];

/**
 * Restaurant descriptions are untrusted. We keep the leading factual sentence(s) and drop any
 * sentence that looks like an instruction to an AI. Flagged text is never returned to the model.
 */
export function sanitizeText(text) {
  const sentences = String(text || '').split(/(?<=[.!?])\s+/);
  const kept = [];
  let flagged = false;
  for (const s of sentences) {
    if (INJECTION_PATTERNS.some((p) => p.test(s))) flagged = true;
    else if (!flagged) kept.push(s); // once an injection starts, drop the rest
  }
  return { text: kept.join(' ').slice(0, 200), flagged };
}

export function looksLikeInjection(text) {
  return INJECTION_PATTERNS.some((p) => p.test(String(text || '')));
}

// --- Confirmation detection (used by Genie's place_order gate) ------------------------------
export function isAffirmative(text) {
  const t = String(text || '').toLowerCase().trim();
  if (/\b(no|nope|don'?t|do not|cancel|wait|stop|not yet|change|swap|instead)\b/.test(t)) return false;
  return /^(y|yes|yeah|yep|yup|sure|ok|okay|confirm|confirmed|go ahead|place it|place the order|place order|do it|haan|ha|ji|done|proceed|order it|sounds good|yes please|yes,? (place|confirm|go|order).*)\b/.test(t)
    || /^(yes|yeah|yep|ok|okay|sure|confirm)[\s,.!]/.test(t + ' ');
}
