import en from './locales/en.js';
import fr from './locales/fr.js';

const LOCALES = { en, fr };
const STORAGE_KEY = 'chess:lang';

function detectLang() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved && LOCALES[saved]) return saved;
  } catch {}
  const langs = (navigator.languages && navigator.languages.length) ? navigator.languages : [navigator.language];
  for (const l of langs) {
    const code = String(l || '').toLowerCase().split('-')[0];
    if (LOCALES[code]) return code;
  }
  return 'en';
}

let current = detectLang();

export function getLang() { return current; }
export function setLang(code) {
  if (!LOCALES[code]) return false;
  current = code;
  try { localStorage.setItem(STORAGE_KEY, code); } catch {}
  document.documentElement.lang = code;
  return true;
}
export function availableLangs() { return Object.keys(LOCALES); }
export function t(key, vars = {}) {
  const dict = LOCALES[current] || LOCALES.en;
  let val = (dict && dict[key] != null) ? dict[key] : (LOCALES.en[key] != null ? LOCALES.en[key] : key);
  if (typeof val === 'function') val = val(vars);
  return String(val).replace(/\{(\w+)\}/g, (_, k) => (vars[k] != null ? vars[k] : ''));
}
export function initI18n() { document.documentElement.lang = current; }