/* Sankirtan POS — Street notes helpers
   Turns goloka's parsed lines into review rows, switches a row between the
   editions Claude listed (language, Soft/Hard), draws the "You wrote" crops
   from the screenshots, and derives the totals and what to learn on submit.
*/

import { Catalog } from './catalog.js?v=20261130';
import { COVER_PILLS } from './config.js?v=20261130';

let _seq = 0;

const LANG_CODES = { English: 'EN', French: 'FR', Spanish: 'ES' };

export function catalogBook(id) {
  return Catalog.books.find(b => b.id === id) || null;
}

function _coverKey(book) {
  return book?.is_stack ? '' : String(book?.category || '')[0] || '';
}

// "stack" with no size written: no book yet, the stacks offered as editions.
function _stackSizeOpen(b) {
  return !catalogBook(b.bookId) && b.alternatives.length > 0 && b.alternatives.every(id => catalogBook(id)?.is_stack);
}

// The current book plus the same work in other languages and covers.
function _editions(b) {
  const ids = [b.bookId, ...b.alternatives];
  return ids.map(catalogBook).filter(Boolean);
}

export const Street = {
  // API lines → review rows. Problems first so the devotee starts with them;
  // the order is fixed here and not re-sorted while they fix things.
  toRows(apiLines, crops) {
    const rank = { fix: 0, check: 1, ready: 2, not_counted: 3 };
    return apiLines
      .map((l, order) => {
        const id = ++_seq;
        return {
          id,
          order,
          serverStatus: l.status,
          reason:     l.reason,
          mergeNote:  l.merge_note,
          otherNote:  l.other_note,
          counted:    l.counted,
          duplicate:  l.duplicate,
          written:    l.sources.map(s => s.text),
          crops:      l.sources.map(s => crops?.[s.page]?.[s.line]).filter(Boolean),
          payments:   l.payments.map(p => ({ ...p, key: 'p' + (++_seq) })),
          books: l.books.map((b, i) => ({
            key:          `${id}:${i}`,
            bookId:       b.book_id,
            origBookId:   b.book_id,
            qty:          b.qty,
            written:      b.written,
            languageOpen: b.language_open,
            langPicked:   false,
            alternatives: b.alternatives,
            learned:      b.learned,
          })),
        };
      })
      .sort((a, b) => (rank[a.serverStatus] - rank[b.serverStatus]) || (a.order - b.order));
  },

  // A line the devotee adds by hand. The id comes from the rows themselves:
  // the counter restarts after a reload.
  newRow(rows) {
    const id = rows.reduce((max, r) => Math.max(max, r.id), 0) + 1;
    return {
      id,
      order: rows.length,
      added: true,
      serverStatus: 'fix',
      reason: '', mergeNote: '', otherNote: '',
      counted: true,
      duplicate: '',
      written: ['Added by hand'],
      crops: [],
      payments: [],
      books: [{
        key: `${id}:0`, bookId: null, origBookId: null, qty: 1, written: '',
        languageOpen: false, langPicked: false, alternatives: [], learned: false,
      }],
    };
  },

  // What still blocks submit on a counted row, in plain words.
  problem(row) {
    if (!row.counted) return '';
    const missing = row.books.filter(b => !catalogBook(b.bookId));
    if (missing.some(b => !_stackSizeOpen(b))) return 'Book not recognised — choose it';
    if (missing.length) return 'Stack size not written — pick one';
    if (row.books.some(b => b.languageOpen && !b.langPicked)) return 'Language not written — pick one';
    return '';
  },

  // ready | check | fix | off — drives the card colour and its status line.
  state(row) {
    if (row.serverStatus === 'not_counted' && !row.counted) return 'off';
    if (row.duplicate === 'maybe' && !row.counted) return 'check';
    if (!row.counted) return 'off';
    const p = Street.problem(row);
    if (p.startsWith('Book')) return 'fix';
    if (p || (row.books.length === 0 && !row.moneyOk)) return 'check';
    return 'ready';
  },

  // The current book first, then the other editions Claude listed.
  editions(b) {
    const seen = new Set();
    return _editions(b).filter(e => !seen.has(e.id) && seen.add(e.id));
  },

  // "English · Bhagavad-gita · Soft"; langLabel is state's label helper.
  editionText(book, langLabel) {
    if (!book) return 'No book chosen';
    return [langLabel(Catalog.languageOf(book)), book.title, Street.coverWord(book)].filter(Boolean).join(' · ');
  },

  // The detail header: what the line still needs, in plain words.
  statusText(row) {
    const s = Street.state(row);
    if (s === 'off') return 'Not counted — ' + (row.reason || 'you left it out');
    if (s === 'fix') return row.added ? 'Choose a book' : 'Book not recognised';
    if (row.duplicate === 'maybe' && !row.counted) return 'Maybe the same message as on another screenshot';
    if (s === 'check') return Street.problem(row).split(' — ')[0] || 'Money with no book';
    const learned = row.books.length > 0 && row.books.every(b => b.learned && b.bookId === b.origBookId);
    return learned ? 'Ready · learned from earlier' : 'Ready';
  },

  // Small inline SVGs (no emoji): status glyphs, chevron, checkmark.
  icon(name) {
    const svg = (body, cls) => `<svg class="sn-icon ${cls}" viewBox="0 0 20 20" aria-hidden="true">${body}</svg>`;
    switch (name) {
      case 'status-ready': return svg('<circle cx="10" cy="10" r="9"/><path d="M6 10.4l2.6 2.6L14.2 7.4" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>', 'sn-icon--ok');
      case 'status-check': return svg('<circle cx="10" cy="10" r="9"/><path d="M10 5.5v5.5" stroke="#fff" stroke-width="2" stroke-linecap="round"/><circle cx="10" cy="14.2" r="1.2" fill="#fff"/>', 'sn-icon--warn');
      case 'status-fix':   return svg('<circle cx="10" cy="10" r="9"/><path d="M7 7l6 6M13 7l-6 6" stroke="#fff" stroke-width="2" stroke-linecap="round"/>', 'sn-icon--err');
      case 'status-off':   return svg('<circle cx="10" cy="10" r="8.25" fill="none" stroke-width="1.5"/><path d="M6.5 10h7" stroke-width="1.5" stroke-linecap="round"/>', 'sn-icon--off');
      case 'chevron':      return svg('<path d="M7.5 4.5l5.5 5.5-5.5 5.5" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>', 'sn-icon--chevron');
      case 'check':        return svg('<path d="M4.5 10.5l3.5 3.5 7.5-8" fill="none" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>', 'sn-icon--check');
    }
    return '';
  },

  coverWord(book) {
    if (book?.is_stack) return 'Stack';
    return { S: 'Soft', H: 'Hard', A: 'Audio', E: 'Ebook + audio' }[_coverKey(book)] || '';
  },

  stackSizeOpen: _stackSizeOpen,

  newKey() {
    return 'p' + (++_seq);
  },

  // Short "ES · Hard" for the table; "?" while the language is still to pick.
  bookLine(b) {
    const book = catalogBook(b.bookId);
    if (!book) return '';
    const language = Catalog.languageOf(book);
    const lang = b.languageOpen && !b.langPicked ? '?' : (LANG_CODES[language] || language.slice(0, 2).toUpperCase());
    const cover = Street.coverWord(book);
    return cover ? `${lang} · ${cover}` : lang;
  },

  coverPill(key) {
    return COVER_PILLS[key] || '';
  },

  coverKey: _coverKey,

  // Cents per method over the counted rows.
  money(rows) {
    const out = { Cash: 0, Card: 0, Other: 0 };
    for (const r of rows) {
      if (!r.counted) continue;
      for (const p of r.payments) out[p.method] = (out[p.method] || 0) + p.amount_cents;
    }
    return out;
  },

  notes(rows) {
    return rows.filter(r => r.counted && r.otherNote).map(r => r.otherNote).join(', ');
  },

  bookCount(rows) {
    const per = b => catalogBook(b.bookId)?.books_per_unit || 1;
    return rows.reduce((n, r) => n + (r.counted ? r.books.reduce((m, b) => m + b.qty * per(b), 0) : 0), 0);
  },

  // What the devotee confirmed. A language or stack size they picked themselves
  // isn't learned: the text didn't say it, so remembering it would make the next
  // guess for them.
  learnExamples(rows) {
    const out = [];
    for (const r of rows) {
      if (!r.counted) continue;
      for (const b of r.books) {
        if (!b.written || !b.bookId || b.languageOpen || _stackSizeOpen({ ...b, bookId: b.origBookId })) continue;
        out.push({ written: b.written, book_id: b.bookId, corrected: b.bookId !== b.origBookId });
      }
    }
    return out;
  },

  // One small image per OCR line the review needs: the devotee checks what they
  // really typed, not what OCR made of it.
  async crops(files, pages, apiLines) {
    const want = {};
    for (const l of apiLines) for (const s of l.sources) {
      if (s.page >= 0) (want[s.page] ||= new Set()).add(s.line);
    }
    const out = {};
    for (const p of Object.keys(want)) {
      const box = i => pages[p]?.lines?.[i]?.box;
      let bmp;
      try { bmp = await createImageBitmap(files[p]); } catch (_) { continue; }
      out[p] = {};
      for (const i of want[p]) {
        const b = box(i);
        if (!b) continue;
        const padX = 16, padY = 10;
        const x = Math.max(0, b.x - padX), y = Math.max(0, b.y - padY);
        const w = Math.min(bmp.width - x, b.w + padX * 2), h = Math.min(bmp.height - y, b.h + padY * 2);
        const scale = Math.min(1, 600 / w);
        const c = document.createElement('canvas');
        c.width = Math.round(w * scale);
        c.height = Math.round(h * scale);
        c.getContext('2d').drawImage(bmp, x, y, w, h, 0, 0, c.width, c.height);
        out[p][i] = c.toDataURL('image/jpeg', 0.8);
      }
      bmp.close?.();
    }
    return out;
  },
};
