/* Sankirtan POS — Catalog Module
   Books: fetched from Goloka API with the logged-in user's JWT
   (localStorage cache fallback for offline).
*/

import { CONFIG, CATEGORY_POINTS, SIZE_LABELS, SIZE_ORDER, COVER_LABELS, COVER_ORDER, COVER_PILLS, LANG_ORDER } from './config.js?v=20261130';
import { DB } from './db.js?v=20261130';

// A "set" is a multi-volume boxed title. The catalog has no flag for it — the
// convention is that the title says so. Whole-word match so "Sunset"/"Asset"
// can't false-positive.
const SET_TITLE_RE = /\bsets?\b/i;

// Lowercase and strip diacritics, so a search ignores accents entirely.
const _fold = (s) => String(s || '')
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase().trim();

// Search words: "bhagavad gita" and "Bhagavad-gītā" fold to the same words.
const _words = (s) => _fold(s).split(/[^a-z0-9]+/).filter(Boolean);

// Books → picker rows: title-sorted, qty zeroed (state.js re-hydrates the qtys).
const _rows = (books) => books
  .sort((a, b) => a.title.localeCompare(b.title))
  .map(b => ({ ...b, qty: 0 }));

// Cover blocks → one flat, title-sorted row list for a group.
//
// The picker used to nest a "Soft cover" / "Hard cover" sub-header above each
// block, which put the only thing distinguishing two identical titles far away
// from the rows themselves. Instead every row carries its own cover pill, and
// the two variants of a title sit next to each other where the difference is
// readable at a glance. The pill is dropped entirely when a group has just one
// cover — there is nothing to disambiguate.
const _flatRows = (blocks) => {
  const filled = blocks.filter(b => b.books.length > 0);
  const showPill = filled.length > 1;
  return filled
    .flatMap(({ coverKey, books }) => books.map(b => ({
      ...b,
      qty: 0,
      coverKey,
      coverPill: showPill ? (COVER_PILLS[coverKey] || '') : '',
    })))
    .sort((a, b) =>
      a.title.localeCompare(b.title) ||
      COVER_ORDER.indexOf(a.coverKey) - COVER_ORDER.indexOf(b.coverKey));
};

export const Catalog = {
  books: [],

  // ── Books ────────────────────────────────────────────────

  async loadBooks(force = false) {
    if (!force) {
      const cached = Catalog._readCache(CONFIG.STORAGE_KEYS.CATALOG_CACHE);
      if (cached) {
        Catalog.books = cached;
        return { source: 'cache', count: cached.length };
      }
    }

    const fresh = await Catalog._fetchAndCache();
    if (fresh) return { source: 'api', count: fresh.length };

    // Fetch failed — fall back to the cache even on a forced load, so a
    // refresh interrupted by a network drop never leaves the picker empty.
    const cached = Catalog._readCache(CONFIG.STORAGE_KEYS.CATALOG_CACHE);
    if (cached) {
      Catalog.books = cached;
      return { source: 'cache', count: cached.length };
    }

    Catalog.books = [];
    return { source: 'empty', count: 0 };
  },

  // Background revalidation: the cached catalog (stock included) goes stale the
  // moment another device on the same account submits, so callers re-fetch on
  // app resume. Returns true only when something actually changed, so callers
  // re-render only then. Errors are swallowed — offline keeps the cached view.
  async refreshBooks() {
    const before = JSON.stringify(Catalog.books);
    const fresh = await Catalog._fetchAndCache();
    return !!fresh && JSON.stringify(fresh) !== before;
  },

  async _fetchAndCache() {
    try {
      const books = await DB.getBooks();
      const active = books
        .filter(b => b.active !== false)
        .map(b => ({ ...b, points_per_unit: b.points_per_unit ?? CATEGORY_POINTS[b.category] ?? 0, books_per_unit: b.books_per_unit ?? 1 }));
      Catalog.books = active;
      Catalog._writeCache(CONFIG.STORAGE_KEYS.CATALOG_CACHE, active);
      return active;
    } catch (err) {
      console.warn('[Catalog] Books fetch failed:', err.message);
      return null;
    }
  },

  // ── Grouped books ─────────────────────────────────────────

  languages() {
    const seen = new Set();
    Catalog.books.forEach(b => { if (b.language) seen.add(b.language); });
    const indexOf = (v) => {
      const i = LANG_ORDER.findIndex(x => x.toLowerCase() === String(v).toLowerCase());
      return i === -1 ? Number.MAX_SAFE_INTEGER : i;
    };
    return [...seen].sort((a, b) => {
      const ia = indexOf(a), ib = indexOf(b);
      return ia !== ib ? ia - ib : String(a).localeCompare(String(b));
    });
  },

  // A stack has no language of its own: it speaks its components' language.
  languageOf(book) {
    return book?.is_stack ? Catalog._stackLangs(book).join('/') : (book?.language || '');
  },

  // Resolve a stack's component books (each item is { book_id }).
  _stackComponents(stack) {
    return (stack.items || [])
      .map(it => Catalog.books.find(b => b.id === it.book_id))
      .filter(Boolean);
  },
  // A stack's language(s) and availability are derived from its components.
  _stackLangs(stack) {
    const langs = [];
    Catalog._stackComponents(stack).forEach(c => { if (c.language && !langs.includes(c.language)) langs.push(c.language); });
    return langs;
  },
  _stackStock(stack) {
    const comps = Catalog._stackComponents(stack);
    return comps.length ? Math.min(...comps.map(c => c.stock || 0)) : 0;
  },
  // Stacks for a language (matched if ANY component is in it), as picker rows.
  stacks(language) {
    return Catalog.books
      .filter(b => b.is_stack)
      .filter(b => !language || Catalog._stackLangs(b).includes(language))
      .map(b => ({ ...b, stock: Catalog._stackStock(b), qty: 0 }))
      .sort((a, b) => a.title.localeCompare(b.title));
  },

  // Every active book reaches the picker: `active` is the only thing allowed to
  // hide a title. Excluded from the BBT score ≠ excluded from distribution, and a
  // book with no size tier yet (S0/H0, page count still missing) is still being
  // handed out. Those land in their own groups instead of being dropped.
  // `order`: 'desc' = Mahabig first (default), 'asc' = Small first. Only the
  // scored size groups reorder; Sets/Other/Stacks always trail.
  groupedBooks(language, order = 'desc') {
    const source = language
      ? Catalog.books.filter(b => b.language === language)
      : Catalog.books;

    const bySize  = {};
    const sets    = [];
    const other   = {};  // coverKey → books, for titles with no scored tier
    const digital = {};  // coverKey → books, A/E tiers
    source.forEach(book => {
      if (book.is_stack) return;  // stacks have their own group, below
      const cat = book.category || '';
      const coverKey = cat[0];
      const size = parseInt(cat[1], 10);
      const isDigital = coverKey === 'A' || coverKey === 'E';
      if (SET_TITLE_RE.test(book.title || '')) {
        sets.push(book);
      } else if (book.exclude_from_bbt || !COVER_LABELS[coverKey] || (!isDigital && !SIZE_LABELS[size])) {
        const key = COVER_LABELS[coverKey] ? coverKey : '?';
        if (!other[key]) other[key] = [];
        other[key].push(book);
      } else if (isDigital) {
        if (!digital[coverKey]) digital[coverKey] = [];
        digital[coverKey].push(book);
      } else {
        if (!bySize[size]) bySize[size] = {};
        if (!bySize[size][coverKey]) bySize[size][coverKey] = [];
        bySize[size][coverKey].push(book);
      }
    });

    const sizes = order === 'asc' ? [...SIZE_ORDER].reverse() : SIZE_ORDER;
    const groups = sizes
      .filter(size => bySize[size])
      .map(size => ({
        sizeKey: size,
        label:   SIZE_LABELS[size],
        points:  CATEGORY_POINTS['S' + size] ?? 0,
        books:   _flatRows(COVER_ORDER.map(c => ({
          coverKey: c, books: _rows(bySize[size][c] || []),
        }))),
      }));

    // Digital covers span tiers 1–4 (or none yet), so there is no single header
    // point value; a pending tier still sits with the other audiobooks.
    // Placed after the reorderable size groups, before the trailing blocks.
    for (const c of ['A', 'E']) if (digital[c]) {
      groups.push({ sizeKey: c === 'A' ? 'audio' : 'ebundle', label: COVER_LABELS[c], points: null, books: _rows(digital[c]) });
    }

    // Sets (boxed multi-volume titles) — one block, no cover pill. Matched on
    // the book's own language like any other row, so the French Srimad-Bhagavatam
    // Set only shows under French.
    if (sets.length) {
      groups.push({ sizeKey: 'sets', label: 'Sets', points: null, books: _rows(sets) });
    }

    // Everything else the BBT doesn't score: excluded titles, and books still
    // waiting on a page count (S0/H0). Distributed all the same.
    const otherBooks = _flatRows([...COVER_ORDER, '?'].map(c => ({
      coverKey: c, books: _rows(other[c] || []),
    })));
    if (otherBooks.length) {
      groups.push({ sizeKey: 'other', label: 'Other titles — not scored', points: null, books: otherBooks });
    }

    // Stacks ride the same group shape so the picker, totals, and qty controls
    // work unchanged. Shown under each language a component belongs to.
    const stacks = Catalog.stacks(language);
    if (stacks.length) {
      groups.push({ sizeKey: 'stack', label: 'Stacks', points: null, books: stacks });
    }
    return groups;
  },

  // Search every language at once — a devotee looking for "gita" wants the
  // French and Spanish editions too, whatever the language filter says.
  // Word by word over title, cover and language, accent- and hyphen-insensitive,
  // so "bhagavad gita", "gita audio" and "gita audio french" all find a match.
  search(query) {
    const q = _words(query);
    if (!q.length) return [];
    return Catalog.books
      .filter(b => {
        const cover = b.is_stack ? 'stack' : COVER_LABELS[String(b.category || '')[0]];
        const hay = _words(`${b.title} ${cover || ''} ${Catalog.languageOf(b)}`);
        return q.every(w => hay.some(h => h.includes(w)));
      })
      .map(b => ({
        ...b,
        qty: 0,
        stock: b.is_stack ? Catalog._stackStock(b) : b.stock,
        coverKey: b.is_stack ? '' : String(b.category || '')[0],
        coverPill: b.is_stack ? '' : COVER_PILLS[String(b.category || '')[0]] || '',
      }))
      .sort((a, b) => a.title.localeCompare(b.title))
      .slice(0, 40);
  },

  // Browse-and-narrow for the Street notes picker: everything when nothing is
  // set, then by title, language, size tier (or 'other' for size pending and
  // stacks) and cover ('stack' for stacks). Language order first, so a
  // devotee's own language leads.
  filter({ query = '', language = '', size = '', cover = '' } = {}) {
    const q = _fold(query);
    const langRank = l => {
      const i = LANG_ORDER.findIndex(x => x.toLowerCase() === String(l).toLowerCase());
      return i === -1 ? LANG_ORDER.length : i;
    };
    return Catalog.books
      .map(b => {
        if (b.is_stack) return { ...b, language: Catalog.languageOf(b), coverKey: 'stack', coverPill: 'STACK', sizeKey: 'other' };
        const cat = String(b.category || '');
        return { ...b, coverKey: cat[0], coverPill: COVER_PILLS[cat[0]] || '', sizeKey: SIZE_LABELS[cat[1]] ? cat[1] : 'other' };
      })
      .filter(b => (!q || _fold(b.title).includes(q))
        && (!language || (b.language || '').split('/').includes(language))
        && (!size || b.sizeKey === size)
        && (!cover || b.coverKey === cover))
      .map(b => ({ ...b, sizeLabel: SIZE_LABELS[b.sizeKey] || '' }))
      .sort((a, b) => (langRank(a.language) - langRank(b.language))
        || String(a.language).localeCompare(String(b.language)) || a.title.localeCompare(b.title));
  },

  // ── localStorage helpers ────────────────────────────────

  _writeCache(key, data) {
    try { localStorage.setItem(key, JSON.stringify({ ts: Date.now(), data })); }
    catch (_) {}
  },

  _readCache(key) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return null;
      const { data } = JSON.parse(raw);
      return Array.isArray(data) && data.length > 0 ? data : null;
    } catch (_) { return null; }
  },
};
