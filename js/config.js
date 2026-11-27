/* Sankirtan POS — Configuration */

// Production API. Dev override (no build step, no UI) — from the browser console:
//   localStorage.setItem('sankirtan_goloka_url', 'http://localhost:8080'); location.reload()
// Remove the key to go back to production.
export const CONFIG = {
  GOLOKA_URL: localStorage.getItem('sankirtan_goloka_url') || 'https://api.iskconmontrealsankirtan.com',
  STORE_NAME: 'ISKCON Montréal — Sankirtan',
  STORAGE_KEYS: {
    CATALOG_CACHE: 'sankirtan_catalog_cache',
    TOKEN:         'sankirtan_token',   // JWT access token
    USER:          'sankirtan_user',    // logged-in user object
    DEVICE:        'sankirtan_device',  // stable device UUID
    REFRESH:       'sankirtan_refresh', // refresh token
    PENDING:       'sankirtan_pending', // queued failed submissions
    RECENT:        'sankirtan_recent',  // last submitted sessions
    DRAFT:         'sankirtan_draft',   // in-progress count; cleared only on confirmed Goloka submit
    STREET:        'sankirtan_street',  // Street notes review in progress, so a reload lands back on it
    LAST_STEP:     'sankirtan_step',    // books/collection, so a reload lands back on the list
    LANGUAGE:      'sankirtan_language',   // last language filter, restored on load
    SIZE_ORDER:    'sankirtan_size_order', // 'desc' (Mahabig first) | 'asc'
    LB_VIEW:       'sankirtan_lb_view',    // leaderboard: 'group' | 'individual'
    LEADERBOARD:   'sankirtan_leaderboard', // 'on' | 'off', the admin switch as last read
  },
};

// Storage keys from the pre-login era (shared write key + devotee picker).
for (const k of ['sankirtan_config', 'sankirtan_devotees_cache']) {
  try { localStorage.removeItem(k); } catch (_) {}
}

// E values arrive pre-doubled from the server (an ebundle counts as 2 books);
// the POS never multiplies points itself.
export const CATEGORY_POINTS = {
  S1: 0.25, H1: 0.25, A1: 0.25, E1: 0.5,
  S2: 0.5,  H2: 0.5,  A2: 0.5,  E2: 1.0,
  S3: 1.0,  H3: 1.0,  A3: 1.0,  E3: 2.0,
  S4: 2.0,  H4: 2.0,  A4: 2.0,  E4: 4.0,
};

export const CATEGORY_LABELS = {
  S4: 'Big Books (Soft)',    S3: 'Medium Books (Soft)',
  S2: 'Small Books (Soft)',  S1: 'Mini Books (Soft)',
  H4: 'Big Books (Hard)',    H3: 'Medium Books (Hard)',
  H2: 'Small Books (Hard)',  H1: 'Mini Books (Hard)',
};

// Sort order: big-to-small, soft before hard within each size
export const CATEGORY_ORDER = ['S4','S3','S2','S1','H4','H3','H2','H1'];

export const SIZE_LABELS  = { 1: 'Small', 2: 'Medium', 3: 'Big', 4: 'Mahabig' };
// Highest-value books first: Mahabig (2 pt) is what a devotee reaches for most,
// so it leads the list instead of sitting below four other groups.
export const SIZE_ORDER   = [4, 3, 2, 1];
export const COVER_LABELS = { S: 'Soft', H: 'Hard', A: 'Audiobook', E: 'Ebook + audiobook' };
export const COVER_ORDER  = ['S', 'H', 'A', 'E'];
// Pill text stays shorter than the label — it sits beside the title in a badge.
export const COVER_PILLS  = { S: 'SOFT', H: 'HARD', A: 'AUDIO', E: 'EBUNDLE' };

export const LANG_LABELS = {
  en: 'English', eng: 'English', english: 'English',
  fr: 'French',  fre: 'French',  fra: 'French',  french: 'French',
};

export const LANG_ORDER = ['English', 'French', 'Spanish', 'Arabic', 'Bengali', 'Hindi'];

// Always shown in the language bar; picking another language adds a pill
// beside these rather than replacing one.
export const ANCHOR_LANGUAGES = ['English', 'French', 'Spanish'];

// Payment methods offered at the POS. A session's donation can be split across
// several methods; the collector keys each one independently and the total is the
// sum of them. goloka books one finance income row per method.
// Labels carry no emoji: they rendered as inconsistent platform glyphs and added
// nothing. `value` is what goloka stores — never change or add one without
// matching the CHECK on sankirtan_session_payments.method.
export const PAYMENT_METHODS = [
  { value: 'Cash',          label: 'Cash' },
  { value: 'Card',          label: 'Card' },
  { value: 'Stripe',        label: 'Stripe' },
  { value: 'Interac',       label: 'Interac' },
  { value: 'Cheque',        label: 'Cheque' },
  { value: 'Bank Transfer', label: 'Bank Transfer' },
  { value: 'Other',         label: 'Other' },
];

// The four that fit one row on a phone; the rest appear when "+" is tapped.
export const PRIMARY_PAYMENT_COUNT = 4;
