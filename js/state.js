/* Sankirtan POS — Reactive State (Sprae)
   Multi-step wizard: login → landing → books → collection → confirm → leaderboard
   Street notes (landing → street → street-review → confirm) fills the same cart
   from WhatsApp notes and submits through the same submitSession.
   The logged-in user is the distributor; sessions are attributed server-side.
*/

import sprae from './vendor/sprae.js?v=20261113';
import { CONFIG, LANG_LABELS, COVER_PILLS, PAYMENT_METHODS, PRIMARY_PAYMENT_COUNT, ANCHOR_LANGUAGES } from './config.js?v=20261130';
import { Catalog } from './catalog.js?v=20261130';
import { Sessions } from './sessions.js?v=20261130';
import { DB } from './db.js?v=20261130';
import { auth } from './auth.js?v=20261130';
import { Street, catalogBook } from './street.js?v=20261130';

// ── Module-level non-reactive ──────────────────────────────
let _toastTimer       = null;
let _headerTaps       = 0;
let _headerTapAt      = 0;
const BUILD           = new URL(import.meta.url).searchParams.get('v');
let _confirmTimer     = null;
// The draft as this tab last wrote or restored it, so a background save from a
// stale tab can't overwrite a newer count saved by another tab.
let _draftRaw         = null;
// Screenshots and their OCR results stay out of reactive state: files and
// line boxes are only needed to draw crops.
let _streetFiles       = [];
let _streetTicker      = null;

// ── Helpers ────────────────────────────────────────────────
function _todayLabel() {
  return new Date().toLocaleDateString('en-CA', {
    weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
  });
}

function _todayISO() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// Parse a dollar-string field into integer cents (0 for blank/invalid).
function _toCents(v) {
  return Math.round(parseFloat(v || 0) * 100) || 0;
}

// A blank amount per payment method, derived from the list so adding a method
// needs no edit here.
function _emptyMethodDollars() {
  return Object.fromEntries(PAYMENT_METHODS.map(pm => [pm.value, '']));
}

// Stacks have no stock of their own and digital titles (audiobook / ebundle)
// mint a BBT code at purchase, so neither carries a count worth showing.
function _tracksStock(book) {
  return !book.is_stack && !/^[AE]/.test(book.category || '') && typeof book.stock === 'number';
}

// Local calendar day for a date-ish value, as YYYY-MM-DD. occurred_at is stored
// day-resolution (…T00:00:00Z), so compare on the date part rather than parsing
// to a local Date, which would shift the day west of UTC.
function _dayKey(value) {
  return String(value).slice(0, 10);
}

// YYYY-MM-DD from a Date's *local* parts. toISOString() would shift the day for
// any timezone east of UTC, silently breaking the streak there.
function _localDayKey(d) {
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

function _daysAgoISO(n) {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d.toISOString().slice(0, 10);
}

// "today" / "yesterday" / "3 days ago" / a date once it stops being relatable.
function _relativeDay(occurredAt) {
  const then = _dayKey(occurredAt);
  const days = Math.round((Date.parse(_todayISO()) - Date.parse(then)) / 86400000);
  if (!Number.isFinite(days)) return '';
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 7)  return `${days} days ago`;
  return new Date(then + 'T00:00:00').toLocaleDateString('en-CA', { month: 'short', day: 'numeric' });
}

// Consecutive calendar days with at least one session, counting back from today
// (or from yesterday — a devotee who has not been out yet today has not broken
// the streak until the day ends).
function _streakDays(dates) {
  const days = new Set(dates.map(_dayKey));
  if (days.size === 0) return 0;
  const cursor = new Date(_todayISO() + 'T00:00:00');   // local midnight today
  if (!days.has(_localDayKey(cursor))) cursor.setDate(cursor.getDate() - 1);
  let streak = 0;
  while (days.has(_localDayKey(cursor))) {
    streak++;
    cursor.setDate(cursor.getDate() - 1);
  }
  return streak;
}

// Calendar month `offset` months back. `to` is the FIRST day of the next month:
// goloka compares occurred_at (RFC3339) to the raw string, so "2026-08-31" would
// sort before "2026-08-31T00:00:00Z" and drop the last day's sessions.
function _monthRange(offset) {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth() - offset, 1);
  const next  = new Date(start.getFullYear(), start.getMonth() + 1, 1);
  const sameYear = start.getFullYear() === now.getFullYear();
  return {
    from:  _localDayKey(start),
    to:    _localDayKey(next),
    label: start.toLocaleDateString('en-CA',
      sameYear ? { month: 'long' } : { month: 'long', year: 'numeric' }),
  };
}

function _readLeaderboardOn() {
  try { return localStorage.getItem(CONFIG.STORAGE_KEYS.LEADERBOARD) === 'on'; }
  catch (_) { return false; }
}

function _readView() {
  try { return localStorage.getItem(CONFIG.STORAGE_KEYS.LB_VIEW) === 'individual' ? 'individual' : 'group'; }
  catch (_) { return 'group'; }
}

// Group rows carry their devotees in `members`; everything else is already one.
function _splitGroups(rows) {
  return rows.flatMap(r => (r.is_group && r.members?.length ? r.members : [r]));
}

function _readJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch (_) { return fallback; }
}

// ── Sprae state ────────────────────────────────────────────
export const state = sprae(document.body, {

  // Navigation
  step:      'landing',
  prevStep:  'landing',
  stepTitle: '',

  // Date
  todayLabel: _todayLabel(),

  // Auth — login wizard sub-steps: email → password | otp
  authStep:    'email',
  authEmail:   '',
  authPassword: '',
  authOtp:     '',
  authError:   '',
  authLoading: false,
  emailFormOpen: false,   // the email form is behind a link; Google leads
  userName:    '',   // display name of the logged-in devotee

  // Books / catalog. The language filter is remembered across sessions — most
  // devotees stay in one language, and re-picking it every time cost a tap.
  bookGroups:       [],
  bookLanguages:    [],
  selectedLanguage: localStorage.getItem(CONFIG.STORAGE_KEYS.LANGUAGE) || '',
  sizeOrder:        localStorage.getItem(CONFIG.STORAGE_KEYS.SIZE_ORDER) === 'asc' ? 'asc' : 'desc',
  langSheetOpen:    false,
  searchQuery:      '',
  searchResults:    [],
  catalogLoading:   false,
  catalogNotice:    '',
  totalBooks:     0,
  totalPoints:    0,
  suggestedCents: 0,

  // Collection. methodDollars stays the single source of truth for the payload:
  // the simple (non-split) UI is a veneer that writes the one typed amount into
  // the selected method, so submitSession's payload building is unchanged.
  paymentMethods: PAYMENT_METHODS,
  methodDollars:  _emptyMethodDollars(),
  collectedCents: 0,
  totalDollars:     '',
  selectedMethod:   'Cash',
  splitOpen:        false,
  allMethodsOpen:   false,
  sessionLocation:  '',
  sessionNote:      '',
  locationOpen:     false,
  submitting:       false,

  summaryOpen:      false,
  clearConfirm:     false,
  bbtInfoOpen:      false,

  // Confirmation
  confirmResult:    null,
  confirmCountdown: 0,
  confirmCollected: '',

  // Leaderboard
  leaderboardOn:       _readLeaderboardOn(),   // hidden until the admin switch is known
  leaderboardPeriod:   'month',
  leaderboardRows:     [],      // rendered rows, derived from the raw ones by the active view
  leaderboardRawRows:  [],      // as returned by the API, groups still folded
  leaderboardLoading:  false,
  leaderboardSortBy:   'points',
  leaderboardSortDir:  'desc',
  // Devotees sharing a group (meta.group in goloka) come back as one merged row.
  // 'group' keeps it merged, 'individual' splits it back into devotees.
  leaderboardView:     _readView(),
  expandedGroups:      [],      // group names currently showing their members
  monthOffset:         0,   // 0 = current month, 1 = last month, …
  lastDevotee:         '',

  // Home stats, all derived from the leaderboard + own sessions.
  statsLoading:        false,
  myBooksYear:         0,
  myPointsYear:        0,
  myRank:              0,
  streakDays:          0,
  lastSessionLabel:    '',
  lastSessionBooks:    0,
  templeBooksMonth:    0,
  templeLocations:     [],
  templeDevoteesMonth: 0,
  showAllLeaders:      false,

  archiveCount:  0,     // sessions stored on this device (submitted archive)
  repushing:     false,
  repushStatus:  '',

  // Street notes
  streetMode:        'text',
  streetText:        '',
  streetFileCount:   0,
  streetBusy:        false,
  // While reading: the fixed step list, and which step is running. Rows are never
  // replaced (Sprae would move a replaced row to the end), so state is derived.
  streetSteps:       [],
  streetStepAt:      0,
  streetStepFailed:  false,
  streetElapsed:     0,      // seconds on the running step, so a long wait looks alive
  streetError:       '',
  streetRows:        [],
  streetCash:        '',
  streetCard:        '',
  streetOther:       '',
  streetMoneyEdited: false,
  streetNote:        '',
  streetFilter:      'all',  // fix | check | ready | all
  streetSelected:    null,   // id of the line shown in the detail sheet / pane
  streetMoneyOpen:   false,
  streetReplaceAsk:  false,
  streetPickerFor:   null,   // { row, key } of the book being chosen
  streetPickerQuery: '',
  streetPickerLang:  '',
  streetPickerSize:  '',
  streetPickerCover: '',
  streetPickerWritten: '',
  streetPickerResults: [],
  streetNoteEdited:  false,

  // UI
  isOffline:    false,
  storageError: false,   // true if the in-progress count could not be saved to the device
  archiveWarning: '',    // set when the submitted archive was pruned / failed to save
  pendingCount: 0,
  pendingError: '',
  toastVisible: false,
  toastText:    '',
  // Home-screen apps have no browser chrome, so the app carries its own reload.
  isStandalone: matchMedia('(display-mode: standalone)').matches || navigator.standalone === true,
  ptrArmed:     false,   // pull-to-refresh pulled past the threshold

  // ── Navigation ─────────────────────────────────────────

  goto(step) {
    this.prevStep = this.step;
    this.step     = step;
    window.scrollTo(0, 0);
    try {
      if (step === 'books' || step === 'collection') localStorage.setItem(CONFIG.STORAGE_KEYS.LAST_STEP, step);
      else localStorage.removeItem(CONFIG.STORAGE_KEYS.LAST_STEP);
    } catch (_) {}
  },

  goBack() {
    // With a sheet open, ← closes it: leaving the review would throw it away.
    if (this.step === 'street-review' && this._streetSheetOpen()) {
      if (!this._popSheet()) this.closeTopSheet();
      return;
    }
    const backMap = {
      books:       'landing',
      collection:  'books',
      confirm:     'landing',
      leaderboard: 'landing',
      street:          'landing',
      'street-review': 'street',
    };
    // Backing out of the review is leaving it on purpose: a reload shouldn't bring it back.
    if (this.step === 'street-review') this._clearStreet();
    this.goto(backMap[this.step] || 'landing');
  },

  headerTitle() {
    return { books: 'Books distributed', collection: 'Collection', leaderboard: 'Leaderboard',
      street: 'Street notes', 'street-review': 'Check your notes' }[this.step]
      || 'Sankirtan POS';
  },

  headerSub() {
    if (this.step === 'books')      return this.userName;
    if (this.step === 'collection' && this.totalBooks === 0) return `${this.userName} · donation only`;
    if (this.step === 'collection') return `${this.userName} · ${this.totalBooks} ${this.totalBooks === 1 ? 'book' : 'books'} · ${this.totalPoints} pts`;
    if (this.step === 'street' || this.step === 'street-review') return this.userName;
    return 'ISKCON Montréal';
  },

  reloadApp() {
    this._saveDraft();
    if (this.step === 'street-review') this._saveStreet();
    location.reload();
  },

  // ── Landing ────────────────────────────────────────────

  // An unsubmitted count that isn't already queued or archived. Start resumes it
  // rather than discarding — clearing is the summary sheet's explicit "Clear count".
  hasOpenCount() {
    return this.step === 'landing' && Sessions.getTotalBooks() > 0
      && !Sessions.hasRecordOf(Sessions.getIdempotencyKey());
  },

  startLabel() {
    if (!this.hasOpenCount()) return 'Start Session';
    const n = Sessions.getTotalBooks();
    return `Resume count · ${n} ${n === 1 ? 'book' : 'books'}`;
  },

  async startSession() {
    if (this.hasOpenCount()) {
      this.goto('books');
      return;
    }
    // A saved count this screen never loaded (slow first load, another tab).
    if (this._restoreDraft()) return;

    Sessions.clear();
    this._clearDraft();
    this.sessionLocation = '';
    this.sessionNote     = '';
    this.goto('books');

    // Refresh book groups (reload if bookGroups is empty)
    if (this.bookGroups.length === 0) {
      await this._loadBooks();
    } else {
      // Reset qtys for a fresh session
      this.bookGroups = this.bookGroups.map(group => ({
        ...group,
        books: group.books.map(b => ({ ...b, qty: 0 })),
      }));
    }
    this._syncTotals();
  },

  // ── Books ──────────────────────────────────────────────

  async _loadBooks() {
    this.catalogLoading = true;
    this.catalogNotice  = '';
    try {
      const result = await Catalog.loadBooks(false);
      this._refreshLanguages();
      if (result.source === 'empty') {
        this.catalogNotice = 'Could not load book catalog — check your connection.';
      } else if (result.source === 'cache') {
        this.catalogNotice = 'Showing cached catalog.';
      }
    } catch (err) {
      this.catalogNotice = 'Could not load catalog: ' + err.message;
    }
    this.catalogLoading = false;
  },

  // Background catalog revalidation, for stock changed by OTHER devices on the
  // same account: this device only force-refreshes after its own submit, so a
  // second phone's submission would otherwise stay invisible until re-login.
  // Called on app resume / reconnect (see the auto-sync block at the bottom).
  // Throttled, and re-renders only when the server data actually changed.
  _catalogRefreshing: false,
  _catalogRefreshedAt: 0,
  async refreshCatalog() {
    if (this._catalogRefreshing || !navigator.onLine || !auth.active) return;
    if (Date.now() - this._catalogRefreshedAt < 30000) return;
    this._catalogRefreshing = true;
    try {
      if (await Catalog.refreshBooks()) {
        this._refreshLanguages();
        this._syncTotals();   // re-hydrate the in-progress qtys after the rebuild
      }
      this._catalogRefreshedAt = Date.now();
    } finally {
      this._catalogRefreshing = false;
    }
  },

  incQty(book) {
    const newQty = (Sessions.getQty(book.id) || 0) + 1;
    Sessions.setQty(book.id, newQty, book);
    this._syncTotals();
    this._saveDraft();
    if (_tracksStock(book) && newQty > book.stock) {
      this._showToast(`Warning: "${book.title}" is over stock (${book.stock}). Distribution will still be recorded.`);
    }
  },

  decQty(book) {
    const newQty = Math.max(0, (Sessions.getQty(book.id) || 0) - 1);
    Sessions.setQty(book.id, newQty, book);
    this._syncTotals();
    this._saveDraft();
  },

  _syncTotals() {
    this.totalBooks    = Sessions.getTotalBooks();
    this.totalPoints   = Sessions.getTotalPoints();
    this.suggestedCents = Sessions.getSuggestedCents();
    // Re-hydrate bookGroups with updated qtys so Sprae re-renders
    this.bookGroups = this.bookGroups.map(group => ({
      ...group,
      books: group.books.map(b => ({ ...b, qty: Sessions.getQty(b.id) })),
    }));
    if (this.searchQuery) this._runSearch();
  },

  // Totals-only refresh for the numeric qty input: updates the scalar totals
  // WITHOUT rebuilding bookGroups (which would re-render the list and reset the
  // input's cursor while typing). Sessions stays the source of truth.
  _syncTotalsOnly() {
    this.totalBooks     = Sessions.getTotalBooks();
    this.totalPoints    = Sessions.getTotalPoints();
    this.suggestedCents = Sessions.getSuggestedCents();
  },

  // ── Draft persistence (crash-proof in-progress count) ──
  // The in-progress count is mirrored to localStorage on every change so a page
  // reload or tab eviction (iOS Safari on screen-lock) can't wipe it. Per the
  // safety rule, the draft is removed ONLY once the session is recorded elsewhere
  // (confirmed by Goloka, or queued in PENDING) or on the explicit "Clear count".
  // `passive` is for lifecycle saves: they never overwrite another tab's draft.

  _saveDraft({ passive = false } = {}) {
    if (passive) {
      let stored = null;
      try { stored = localStorage.getItem(CONFIG.STORAGE_KEYS.DRAFT); } catch (_) {}
      if (stored !== null && stored !== _draftRaw) return;
    }
    const draft = {
      step:             this.step,
      selectedLanguage: this.selectedLanguage,
      sessionLocation:  this.sessionLocation,
      sessionNote:      this.sessionNote,
      methodDollars:    this.methodDollars,
      totalDollars:     this.totalDollars,
      selectedMethod:   this.selectedMethod,
      splitOpen:        this.splitOpen,
      entries:          Sessions.entries,
      idempotencyKey:   Sessions.getIdempotencyKey(),
      saved_at:         new Date().toISOString(),
    };
    try {
      const raw = JSON.stringify(draft);
      localStorage.setItem(CONFIG.STORAGE_KEYS.DRAFT, raw);
      _draftRaw = raw;
      if (this.storageError) this.storageError = false;
    } catch (_) {
      this.storageError = true;   // fail loud — never lose a count silently
    }
  },

  _clearDraft() {
    try { localStorage.removeItem(CONFIG.STORAGE_KEYS.DRAFT); } catch (_) {}
    _draftRaw = null;
  },

  // Surface archive save problems — pruning or failure must never be silent.
  _reportArchive(status) {
    if (status === 'pruned') {
      this.archiveWarning = '⚠ Device archive is full — oldest submitted sessions were removed to make space. Consider backing up soon.';
    } else if (status === 'error') {
      this.archiveWarning = '⚠ Could not keep a copy of the submitted session on this device (storage full).';
    }
  },

  // Restore a saved in-progress count after a reload/eviction. Returns true if a
  // draft with recorded books, or a donation with no book, was recovered.
  _restoreDraft() {
    let draft, raw;
    try {
      raw = localStorage.getItem(CONFIG.STORAGE_KEYS.DRAFT);
      if (!raw) return false;
      draft = JSON.parse(raw);
    } catch (_) { return false; }
    if (!draft || !Array.isArray(draft.entries)) return false;
    const hasMoney = Object.values(draft.methodDollars || {}).some(v => _toCents(v) > 0);
    if (draft.entries.length === 0 && !hasMoney) return false;

    // If this draft's session is already recorded somewhere durable (queued in
    // PENDING or archived after a confirmed submit), restoring it would resurrect
    // an already-recorded count. The data is safe elsewhere — discard the draft
    // and say so, instead of risking a confusing duplicate.
    if (draft.idempotencyKey && Sessions.hasRecordOf(draft.idempotencyKey)) {
      this._clearDraft();
      this._showToast('Previous count was already submitted — starting fresh.');
      return false;
    }

    // Rehydrate the session into memory
    _draftRaw = raw;
    Sessions.entries = draft.entries;
    if (draft.idempotencyKey) Sessions.idempotencyKey = draft.idempotencyKey;

    // Restore wizard context
    this.sessionLocation = draft.sessionLocation || '';
    this.sessionNote     = draft.sessionNote     || '';
    // Merged over the blank map, not assigned: a draft written before a method
    // was added would otherwise restore without that method's key.
    if (draft.methodDollars)    this.methodDollars    = { ..._emptyMethodDollars(), ...draft.methodDollars };
    if (draft.selectedLanguage) this.selectedLanguage = draft.selectedLanguage;
    if (draft.selectedMethod)   this.selectedMethod   = draft.selectedMethod;
    this.totalDollars = draft.totalDollars || '';
    // Fall back to inferring the split view from the amounts themselves, so a
    // draft written before these fields existed still restores coherently.
    const funded = Object.values(draft.methodDollars || {}).filter(v => _toCents(v) > 0).length;
    this.splitOpen      = draft.splitOpen ?? funded > 1;
    this.allMethodsOpen = this.splitOpen;

    // Rebuild the book list for the saved language and overlay the saved qtys
    this._rebuildGroups();
    this._syncTotals();
    this._syncCollected();

    // Land the user back where they were
    this.goto(draft.step === 'collection' ? 'collection' : 'books');
    this._showToast('✓ Recovered your in-progress count.');
    return true;
  },

  // Set a book's qty from the free-text numeric field (digits only).
  setBookQty(book, value) {
    const digits = String(value).replace(/\D+/g, '');
    const qty = digits ? parseInt(digits, 10) : 0;
    Sessions.setQty(book.id, qty, book);
    this._syncTotalsOnly();
    this._saveDraft();
    if (_tracksStock(book) && qty > book.stock) {
      this._showToast(`Warning: "${book.title}" is over stock (${book.stock}). Distribution will still be recorded.`);
    }
  },

  _refreshLanguages() {
    this.bookLanguages = Catalog.languages();
    if (!this.selectedLanguage || !this.bookLanguages.includes(this.selectedLanguage)) {
      this.selectedLanguage = this.bookLanguages[0] || '';
    }
    this._rebuildGroups();
  },

  _rebuildGroups() {
    this.bookGroups = Catalog.groupedBooks(this.selectedLanguage, this.sizeOrder);
    if (this.searchQuery) this._runSearch();
  },

  onSearchInput(e) {
    this.searchQuery = e.target.value;
    this._runSearch();
  },

  clearSearch() {
    this.searchQuery   = '';
    this.searchResults = [];
  },

  _runSearch() {
    this.searchResults = Catalog.search(this.searchQuery)
      .map(b => ({ ...b, qty: Sessions.getQty(b.id) }));
  },

  toggleSizeOrder() {
    this.sizeOrder = this.sizeOrder === 'desc' ? 'asc' : 'desc';
    try { localStorage.setItem(CONFIG.STORAGE_KEYS.SIZE_ORDER, this.sizeOrder); } catch (_) {}
    this._rebuildGroups();
    this._syncTotals();
  },

  setLanguage(lang) {
    this.selectedLanguage = lang;
    this.langSheetOpen    = false;
    try { localStorage.setItem(CONFIG.STORAGE_KEYS.LANGUAGE, lang); } catch (_) {}
    this._rebuildGroups();
    this._syncTotals();
    this._saveDraft();
  },

  // English/French/Spanish are permanent; a fourth pill appears when the
  // selected language isn't one of them.
  primaryLanguages() {
    const anchors = ANCHOR_LANGUAGES.filter(l => this.bookLanguages.includes(l));
    if (this.selectedLanguage && !anchors.includes(this.selectedLanguage)) {
      return [...anchors, this.selectedLanguage];
    }
    return anchors;
  },

  overflowLanguages() {
    const top = this.primaryLanguages();
    return this.bookLanguages.filter(l => !top.includes(l));
  },

  openLangSheet()  { this.langSheetOpen = true; },
  closeLangSheet() { this.langSheetOpen = false; },

  langLabel(lang) {
    return LANG_LABELS[String(lang).toLowerCase()] || lang;
  },

  // ── Book row display ───────────────────────────────────
  // One meta line per row: price, then availability. Titles with no price show
  // availability alone — a missing price is a catalog gap, not a reason to hide
  // a book that is being handed out.

  bookMeta(book) {
    const parts = [];
    if (book.retail_price_cents) parts.push('$' + (book.retail_price_cents / 100).toFixed(0));
    if (book.is_stack) {
      // Say "stack of 10", not "10 books": one tap on this row adds ten to the
      // total, and a bare book count made that jump look like a miscount.
      parts.push('stack of ' + book.books_per_unit);
    } else {
      // Same reasoning for ebundles: one tap adds 2 to the total.
      if ((book.books_per_unit || 1) > 1) parts.push('counts as ' + book.books_per_unit + ' books');
      if (_tracksStock(book)) {
        // Depth matters: −1 is drift, −10 means the recorded stock is wrong.
        if (book.stock < 0)       parts.push('out of stock (−' + Math.abs(book.stock) + ')');
        else if (book.stock === 0) parts.push('out of stock');
        else if (book.stock <= 3) parts.push('last ' + book.stock);
        else                      parts.push(String(book.stock));
      }
    }
    return parts.join(' · ');
  },

  coverPillClass(key) {
    return { S: 'cover-pill--soft', H: 'cover-pill--hard', A: 'cover-pill--audio', E: 'cover-pill--ebundle' }[key] || 'cover-pill--soft';
  },

  // Dimmed, but "+" stays live: an inaccurate stock count is recoverable,
  // a lost count is not.
  bookOut(book) {
    return _tracksStock(book) && book.stock <= 0;
  },

  // ── Session summary ────────────────────────────────────
  // Exactly what will be POSTed, one row per counted title. Stacks are why it
  // exists: one tap adds books_per_unit, so the total can outrun the taps.

  sessionLines() {
    return Sessions.entries
      .filter(e => e.qty > 0)
      .map(e => {
        const per = e.books_per_unit || 1;
        // Drafts written before language was snapshotted fall back to the catalog.
        const lang = e.language || Catalog.books.find(b => b.id === e.book_id)?.language || '';
        return {
          title:  e.title,
          language: lang ? this.langLabel(lang) : '',
          // Cover variants share a title, so the summary needs the same
          // disambiguation the picker rows carry.
          coverKey: String(e.category || '')[0],
          cover:  COVER_PILLS[String(e.category || '')[0]] || '',
          qty:    e.qty,
          per,
          books:  e.qty * per,
          points: Math.round(e.qty * (e.points_per_unit || 0) * 100) / 100,
          // ?? covers drafts persisted before is_stack was snapshotted —
          // those predate ebundles, so inferring from per is safe there.
          isStack: e.is_stack ?? per > 1,
        };
      })
      .sort((a, b) => b.books - a.books);
  },

  openSummary()  { this.summaryOpen = true;  this.clearConfirm = false; },
  closeSummary() { this.summaryOpen = false; this.clearConfirm = false; },

  askClearCount()    { this.clearConfirm = true; },
  cancelClearCount() { this.clearConfirm = false; },

  // Escape hatch for a wrong count — otherwise the only way back to zero was
  // decrementing every row by hand.
  clearCount() {
    const cleared = this.totalBooks;
    this.clearConfirm = false;
    Sessions.clear();
    this._clearDraft();
    this.summaryOpen = false;
    this.bookGroups = this.bookGroups.map(group => ({
      ...group,
      books: group.books.map(b => ({ ...b, qty: 0 })),
    }));
    this._syncTotals();
    this.goto('books');
    this._showToast(`Count cleared — ${cleared} book(s) removed.`);
  },

  // ── Collection ─────────────────────────────────────────

  gotoCollection() {
    this._syncCollected();
    this._saveDraft();
    this.goto('collection');
    setTimeout(() => {
      const input = document.querySelector('.method-input-wrap .actual-input');
      if (input) { input.focus(); input.select(); }
    }, 100);
  },

  onLocationInput(e) {
    this.sessionLocation = e.target.value;
    this._saveDraft();
  },

  onNoteInput(e) {
    this.sessionNote = e.target.value;
    this._saveDraft();
  },

  // Total collected = sum of every method input. Invoked from the method inputs'
  // :oninput as a scope method so `this` is the Sprae state (mirrors _syncTotals).
  _syncCollected() {
    let total = 0;
    for (const k in this.methodDollars) total += _toCents(this.methodDollars[k]);
    this.collectedCents = total;
  },

  // ── Amount & method ────────────────────────────────────
  // One amount by one method is the default; splitting is opt-in.

  visibleMethods() {
    return this.allMethodsOpen ? this.paymentMethods : this.paymentMethods.slice(0, PRIMARY_PAYMENT_COUNT);
  },

  hiddenMethodCount() {
    return this.allMethodsOpen ? 0 : this.paymentMethods.length - PRIMARY_PAYMENT_COUNT;
  },

  showAllMethods() { this.allMethodsOpen = true; },

  onTotalInput(e) {
    this.totalDollars = e.target.value;
    this._applySingleAmount();
    this._saveDraft();
  },

  selectMethod(method) {
    this.selectedMethod = method;
    if (!this.splitOpen) this._applySingleAmount();
    this._saveDraft();
  },

  // Non-split: the whole amount belongs to one method.
  _applySingleAmount() {
    const next = {};
    for (const k of Object.keys(this.methodDollars)) next[k] = '';
    next[this.selectedMethod] = this.totalDollars;
    this.methodDollars = next;
    this._syncCollected();
  },

  toggleSplit() {
    if (this.splitOpen) {
      // Collapse folds the split into the selected method so the total holds.
      this.totalDollars = this.collectedCents ? (this.collectedCents / 100).toFixed(2) : '';
      this.splitOpen = false;
      this._applySingleAmount();
    } else {
      this.splitOpen = true;
      this.allMethodsOpen = true;
    }
    this._saveDraft();
  },

  onMethodInput(e, method) {
    this.methodDollars[method] = e.target.value;
    this._syncCollected();
    this._saveDraft();
  },

  // ── Location ───────────────────────────────────────────
  // Spots the whole temple has used recently, from goloka, so a devotee heading
  // to a street or festival someone else covered gets the same chip. Falls back
  // to this device's archive offline.

  recentLocations() {
    if (this.templeLocations.length > 0) return this.templeLocations;
    const seen = [];
    for (const entry of Sessions.getRecent()) {
      const loc = ((entry.payload && entry.payload.location) || '').trim();
      if (loc && !seen.includes(loc)) seen.push(loc);
      if (seen.length >= 4) break;
    }
    return seen;
  },

  setLocation(loc) {
    this.sessionLocation = this.sessionLocation === loc ? '' : loc;
    this.locationOpen = false;
    this._saveDraft();
  },

  openLocationInput() { this.locationOpen = true; },

  // ── Submission ─────────────────────────────────────────

  async submitSession() {
    if (this.submitting) return;

    if (!auth.active) {
      this._showToast('✗ Signed out — your draft is kept on this device. Sign in to submit.');
      this._showLogin();
      return;
    }

    // Writing requires sankirtan:create (sankirtan:view is read-only). Catch it
    // here with a clear message instead of letting the API return a bare 403.
    if (!auth.can('sankirtan:create')) {
      this._showToast('This account can only view — ask your sankirtan leader for the Book Distributor role to submit sessions.');
      return;
    }

    this._syncCollected();

    // Goloka takes books with no money, or money with no book, but not neither.
    if (this.totalBooks === 0 && this.collectedCents === 0) {
      this._showToast('Count a book or enter the donation amount.');
      return;
    }

    // One payment line per method with a positive amount; collected_cents is
    // derived server-side as the sum of these lines.
    const payments = [];
    for (const m of Object.keys(this.methodDollars)) {
      const cents = _toCents(this.methodDollars[m]);
      if (cents > 0) payments.push({ method: m, amount_cents: cents });
    }

    // No distributor field: Goloka attributes the session to the JWT user.
    const payload = {
      occurred_at: _todayISO(),
      location:    this.sessionLocation.trim() || undefined,
      note:        this.sessionNote.trim() || undefined,
      books:       Sessions.toApiBooks(),
      payments,
    };

    const key = Sessions.getIdempotencyKey();

    this.submitting = true;
    const what = this.totalBooks > 0 ? `${this.totalBooks} book(s)` : 'Donation';
    try {
      const result = await DB.postSession(payload, key);
      // Archive the acked session (payload + key kept on-device forever) so the
      // POS can always re-push ALL books distributed if Goloka ever loses data.
      this._reportArchive(Sessions.saveRecent(result, payload, key));
      this.archiveCount = Sessions.getRecent().length;
      Sessions.clear();
      this._clearDraft();   // the count is in Goloka AND in the on-device archive
      this.confirmResult    = result;
      this.confirmCollected = '$' + (this.collectedCents / 100).toFixed(2);
      this.lastDevotee      = this.userName;
      this.goto('confirm');
      this._startConfirmCountdown();
      this._showToast(`✓ ${what} registered in Goloka — copy kept on this device.`);
      // Refresh catalog so next session sees the decremented stock.
      Catalog.loadBooks(true).then(() => this._refreshLanguages());
      this.loadHomeStats();   // the submission just changed rank, streak and totals
    } catch (err) {
      console.warn('[DB] postSession failed:', err.message);
      Sessions.savePending(payload, key, auth.userId);
      this.pendingCount = Sessions.getPending().length;
      this.isOffline    = true;
      // Queued under this key, so books counted from here on need a fresh
      // session — kept on the old key they'd be dropped as already recorded.
      // Only once the queue write is confirmed; otherwise the draft is the copy.
      if (Sessions.hasRecordOf(key)) {
        Sessions.clear();
        this._clearDraft();
        this._syncTotals();
        this._resetToLanding();
      }
      if (err.authExpired) {
        // Session expired mid-submit: the count is queued under this user and
        // will flush automatically right after they sign back in.
        this.pendingError = '';
        this._showToast(`✗ Signed out — ${what} kept SAFE on this device. Sign in to submit.`);
        this._showLogin();
      } else if (err.status) {
        // "Server said no" (status set) vs "network down" (no status).
        this.pendingError = `${err.message} (HTTP ${err.status})`;
        this._showToast(`✗ Goloka rejected the session: ${err.message} — ${what} kept SAFE on this device.`);
      } else {
        this.pendingError = '';
        this._showToast(`✗ Goloka unreachable — ${what} kept SAFE on this device. Will resubmit automatically.`);
      }
    }
    this.submitting = false;
  },

  // ── Confirmation countdown ─────────────────────────────

  _startConfirmCountdown() {
    clearInterval(_confirmTimer);
    this.confirmCountdown = 5;
    _confirmTimer = setInterval(() => {
      this.confirmCountdown -= 1;
      if (this.confirmCountdown <= 0) {
        clearInterval(_confirmTimer);
        this._resetToLanding();
      }
    }, 1000);
  },

  _resetToLanding() {
    this.sessionLocation  = '';
    this.sessionNote      = '';
    this.methodDollars    = _emptyMethodDollars();
    this.collectedCents   = 0;
    this.totalDollars     = '';
    this.splitOpen        = false;
    this.allMethodsOpen   = false;
    this.locationOpen     = false;
    this.clearConfirm     = false;
    this.confirmResult    = null;
    this.confirmCountdown = 0;
    this.goto('landing');
  },

  // ── Pending retry ──────────────────────────────────────

  async retryPending() {
    const pending = Sessions.getPending();
    if (pending.length === 0) { this.pendingCount = 0; this.pendingError = ''; return; }

    let succeeded = 0;
    let foreign   = 0;
    let lastErr   = null;
    for (const item of pending) {
      // The server attributes every submission to whoever holds the JWT, so a
      // session queued by a different user must wait for its owner to sign in.
      // Legacy items queued before the login rollout carry no user_id and flush
      // under the current user.
      if (item.user_id && auth.userId && item.user_id !== auth.userId) { foreign++; continue; }
      // Legacy pending items queued before the idempotency rollout don't carry
      // a key. Mint one inline so the request can flow through Goloka's new
      // required-header check; otherwise the row would be stuck forever.
      const key = item.idempotency_key || crypto.randomUUID();
      try {
        const result = await DB.postSession(item.payload, key);
        this._reportArchive(Sessions.saveRecent(result, item.payload, key));
        Sessions.removePending(item.id);
        succeeded++;
      } catch (err) {
        console.warn('[Retry] Failed for id', item.id, err.message);
        lastErr = err;
        if (err.authExpired) break;   // no point retrying the rest without a session
      }
    }

    this.pendingCount = Sessions.getPending().length;
    this.archiveCount = Sessions.getRecent().length;
    if (this.pendingCount === 0) { this.isOffline = false; this.pendingError = ''; }
    else if (lastErr) {
      this.pendingError = lastErr.status
        ? `${lastErr.message} (HTTP ${lastErr.status})`
        : lastErr.message;
    }

    if (lastErr && lastErr.authExpired) {
      this._showToast('✗ Signed out — queued session(s) kept on this device. Sign in to submit.');
      this._showLogin();
      return;
    }
    if (succeeded > 0 && this.pendingCount === 0) {
      this._showToast(`✓ ${succeeded} queued session(s) now registered in Goloka.`);
    } else if (succeeded > 0) {
      this._showToast(`✓ ${succeeded} now registered in Goloka, ${this.pendingCount} still kept on this device — see banner.`);
    } else if (foreign > 0 && foreign === pending.length) {
      this._showToast(`${foreign} pending session(s) belong to another account — that devotee must sign in to submit them.`);
    } else if (lastErr) {
      const detail = lastErr.status ? `${lastErr.message} (HTTP ${lastErr.status})` : lastErr.message;
      this._showToast(`✗ Retry failed: ${detail}`);
    } else {
      this._showToast('✗ Still offline — will retry later.');
    }
  },

  // Wipe the pending queue. For when a queued payload is permanently rejected
  // by Goloka (schema drift, deleted distributor, etc.) and the user has
  // accepted the donation is lost from the POS's perspective.
  discardPending() {
    Sessions.getPending().forEach(p => Sessions.removePending(p.id));
    this.pendingCount = 0;
    this.pendingError = '';
    this.isOffline    = false;
    this._showToast('Pending session(s) discarded.');
  },

  // ── Home stats ─────────────────────────────────────────
  // Derived from two endpoints the POS already reads. Never awaited: the
  // landing screen must work before these resolve, or offline.

  async loadHomeStats() {
    if (this.statsLoading) return;
    this.statsLoading = true;
    const me = this.userName;

    const [year, month, sessions, templeSessions] = await Promise.all([
      DB.getLeaderboard('year').catch(() => null),
      DB.getLeaderboard('month').catch(() => null),
      DB.getSessions({ distributor: me, from: _daysAgoISO(90) }).catch(() => null),
      DB.getSessions({ from: _daysAgoISO(30) }).catch(() => null),
    ]);

    // Home stats are personal — split groups so my own totals show, not my group's.
    if (year && Array.isArray(year.results)) {
      const rows = _splitGroups(year.results).sort((a, b) => b.points - a.points);
      const i = rows.findIndex(r => this.isMe(r));
      const mine = i === -1 ? null : rows[i];
      this.myBooksYear  = mine ? mine.books : 0;
      this.myPointsYear = mine ? Math.round(mine.points * 100) / 100 : 0;
      this.myRank       = i === -1 ? 0 : i + 1;
    }

    if (month && Array.isArray(month.results)) {
      this.templeBooksMonth    = month.results.reduce((s, r) => s + (r.books || 0), 0);
      this.templeDevoteesMonth = _splitGroups(month.results).length;
    }

    if (Array.isArray(sessions)) {
      const mySessions = sessions.filter(s => s.distributor_name === me);
      const last = mySessions[0];
      this.lastSessionLabel = last ? _relativeDay(last.occurred_at) : '';
      this.lastSessionBooks = last ? last.total_books : 0;
      this.streakDays       = _streakDays(mySessions.map(s => s.occurred_at));
    }

    if (Array.isArray(templeSessions)) {
      const seen = [];
      for (const session of templeSessions) {
        const loc = (session.location || '').trim();
        if (loc && !seen.includes(loc)) seen.push(loc);
        if (seen.length >= 4) break;
      }
      this.templeLocations = seen;
    }

    this.statsLoading = false;
  },

  // ── Leaderboard ────────────────────────────────────────

  async loadLeaderboardSwitch() {
    let res;
    try { res = await DB.getOrgSettings(); } catch (_) { return; }
    this.leaderboardOn = res.sankirtan_leaderboard !== false;
    try { localStorage.setItem(CONFIG.STORAGE_KEYS.LEADERBOARD, this.leaderboardOn ? 'on' : 'off'); } catch (_) {}
    if (!this.leaderboardOn && this.step === 'leaderboard') this.goto('landing');
  },

  gotoLeaderboard() {
    if (!this.leaderboardOn) return;
    this.goto('leaderboard');
    this.loadLeaderboard();
  },

  async loadLeaderboard() {
    this.leaderboardLoading = true;
    this.leaderboardRows    = [];
    try {
      // A past month goes through the same endpoint with an explicit window, so
      // its rows are grouped by the server exactly like every other period.
      const range = this.leaderboardPeriod === 'month' && this.monthOffset > 0
        ? _monthRange(this.monthOffset)
        : {};
      this.leaderboardRawRows = (await DB.getLeaderboard(this.leaderboardPeriod, range)).results;
      this.expandedGroups     = [];
      this._applyLeaderboardView();   // derives the rows, then sorts and ranks them
    } catch (err) {
      console.warn('[Leaderboard] Failed:', err.message);
      this._showToast('Could not load leaderboard: ' + err.message);
    }
    this.leaderboardLoading = false;
  },

  setPeriod(period) {
    this.leaderboardPeriod = period;
    this.showAllLeaders    = false;
    if (period !== 'month') this.monthOffset = 0;
    this.loadLeaderboard();
  },

  // ── Group / individual view ────────────────────────────

  _applyLeaderboardView() {
    this.leaderboardRows = this.leaderboardView === 'individual'
      ? _splitGroups(this.leaderboardRawRows)
      : this.leaderboardRawRows;
    this.applyLeaderboardSort();
  },

  setLeaderboardView(view) {
    if (this.leaderboardView === view) return;
    this.leaderboardView = view;
    this.expandedGroups  = [];
    try { localStorage.setItem(CONFIG.STORAGE_KEYS.LB_VIEW, view); } catch (_) {}
    this._applyLeaderboardView();
  },

  hasGroups() {
    return this.leaderboardRawRows.some(r => r.is_group);
  },

  isGroupExpanded(row) {
    return this.expandedGroups.includes(row.distributor_name);
  },

  toggleGroup(row) {
    if (!row.is_group) return;
    const name = row.distributor_name;
    this.expandedGroups = this.isGroupExpanded(row)
      ? this.expandedGroups.filter(n => n !== name)
      : [...this.expandedGroups, name];
  },

  // Concrete beats relative: "August" and "2026" say what you are looking at,
  // where "This Month" / "This Year" need a second of thought.
  periodLabel(period) {
    if (period === 'month') return _monthRange(this.monthOffset).label;
    if (period === 'year')  return String(new Date().getFullYear());
    return 'All time';
  },

  // Step back through months; never past the current one.
  stepMonth(delta) {
    const next = this.monthOffset + delta;
    if (next < 0) return;
    this.monthOffset       = next;
    this.leaderboardPeriod = 'month';
    this.showAllLeaders    = false;
    this.loadLeaderboard();
  },

  // Rows carry the distributor's user id; match on that, since a devotee folded
  // into a group no longer appears under their own name.
  isMe(row) {
    const id = Number(auth.userId);
    if (id && row.distributor_id) return row.distributor_id === id;
    return row.distributor_name === this.userName;
  },

  myLeaderRow() {
    return this.leaderboardRows.find(r => this.isMe(r)) || null;
  },

  // The group I distribute under, when the board is merged and I'm inside one.
  myGroupRow() {
    if (this.leaderboardView !== 'group') return null;
    return this.leaderboardRows.find(r => r.is_group && (r.members || []).some(m => this.isMe(m))) || null;
  },

  // My own totals, whether or not a group is hiding them.
  myOwnRow() {
    const group = this.myGroupRow();
    if (group) return group.members.find(m => this.isMe(m)) || null;
    return this.myLeaderRow();
  },

  // The ranked row I sit in: my own, or the group standing in for me.
  myRankRow() {
    return this.myLeaderRow() || this.myGroupRow();
  },

  topLeaders() {
    return this.showAllLeaders ? this.leaderboardRows : this.leaderboardRows.slice(0, 8);
  },

  hiddenLeaderCount() {
    return Math.max(0, this.leaderboardRows.length - this.topLeaders().length);
  },

  revealAllLeaders() { this.showAllLeaders = true; },

  openBbtInfo()  { this.bbtInfoOpen = true; },
  closeBbtInfo() { this.bbtInfoOpen = false; },

  leaderboardBooks() {
    return this.leaderboardRows.reduce((s, r) => s + (r.books || 0), 0);
  },

  // Counts devotees, not group rows, so the caption reads the same in both views.
  leaderboardDevotees() {
    return _splitGroups(this.leaderboardRawRows).length;
  },

  // Intuitive first-click direction: names A→Z; "more is better" metrics high→low;
  // BBT % low→high (lower = more goes to the temple).
  lbDefaultDir(col) { return (col === 'distributor_name' || col === 'bbt_pct') ? 'asc' : 'desc'; },

  lbSortArrow(col) {
    if (this.leaderboardSortBy !== col) return '';
    return this.leaderboardSortDir === 'asc' ? ' ↑' : ' ↓';
  },

  sortLeaderboard(col) {
    if (this.leaderboardSortBy === col) this.leaderboardSortDir = this.leaderboardSortDir === 'asc' ? 'desc' : 'asc';
    else { this.leaderboardSortBy = col; this.leaderboardSortDir = this.lbDefaultDir(col); }
    this.applyLeaderboardSort();
  },

  applyLeaderboardSort() {
    const col = this.leaderboardSortBy, dir = this.leaderboardSortDir === 'asc' ? 1 : -1;
    const sorted = [...this.leaderboardRows].sort((a, b) => {
      let av = a[col], bv = b[col];
      if (av == null && bv == null) return 0;
      if (av == null) return 1;            // null bbt_pct ("—") always last, both directions
      if (bv == null) return -1;
      if (typeof av === 'string' || typeof bv === 'string') return String(av).localeCompare(String(bv)) * dir;
      return (av - bv) * dir;
    });
    this.leaderboardRows = sorted.map((r, i) => ({ ...r, rank: i + 1 }));  // new array → Sprae re-renders
  },

  // ── Auth ───────────────────────────────────────────────
  // Mirrors Mandir's login flow: email first; the server answers with
  // `password_required` or `otp_required` (or a token directly for trusted
  // devices), and Google is a one-tap alternative.

  _showLogin() {
    this.authStep      = 'email';
    this.authPassword  = '';
    this.authOtp       = '';
    this.emailFormOpen = false;
    this.goto('login');
  },

  openEmailForm()  { this.emailFormOpen = true;  this.authError = ''; },
  closeEmailForm() { this.emailFormOpen = false; this.authError = ''; },

  // "Different email" / "Start over" from the password and OTP steps return to
  // the email field, not to the Google-first screen the devotee already left.
  restartEmail() {
    this.authStep      = 'email';
    this.authPassword  = '';
    this.authOtp       = '';
    this.emailFormOpen = true;
    this.authError     = '';
  },

  async authSubmitEmail() {
    if (this.authLoading || !this.authEmail.trim()) return;
    this.authError   = '';
    this.authLoading = true;
    try {
      const res = await DB.login(this.authEmail.trim(), '');
      if (res.step === 'password_required')  this.authStep = 'password';
      else if (res.step === 'otp_required')  this.authStep = 'otp';
      else if (res.token) {
        auth.save(res.token, res.user, res.refresh_token);
        await this._postLogin();
      }
    } catch (err) {
      this.authError = err.message || 'Sign in failed';
    }
    this.authLoading = false;
  },

  async authSubmitPassword() {
    if (this.authLoading) return;
    this.authError   = '';
    this.authLoading = true;
    try {
      const res = await DB.login(this.authEmail.trim(), this.authPassword);
      if (res.step === 'otp_required') this.authStep = 'otp';
      else if (res.token) {
        auth.save(res.token, res.user, res.refresh_token);
        await this._postLogin();
      }
    } catch (err) {
      this.authError = err.message || 'Sign in failed';
    }
    this.authLoading = false;
  },

  async authVerifyOtp() {
    if (this.authLoading) return;
    this.authError   = '';
    this.authLoading = true;
    try {
      const res = await DB.verifyOtp(this.authEmail.trim(), this.authOtp.trim());
      auth.save(res.token, res.user, res.refresh_token);
      await this._postLogin();
    } catch (err) {
      this.authError = err.message || 'Verification failed';
    }
    this.authLoading = false;
  },

  async authGoogle() {
    this.authError = '';
    try {
      const { url } = await DB.googleUrl();
      window.location.href = url;
    } catch (err) {
      this.authError = 'Could not connect to server';
    }
  },

  async logout() {
    await DB.logout();          // best-effort refresh-token revocation
    auth.clear();               // auth keys only — queue/archive/draft survive
    this.userName = '';
    this._showLogin();
  },

  // ── Re-push (disaster recovery) ────────────────────────
  // Re-send EVERY session this device knows about (queued + archived) with its
  // original idempotency key. Goloka computes the delta: sessions it already has
  // are replayed (no duplicate row, no double stock decrement); sessions it lost
  // (e.g. DB restored from an older backup) are recreated. Safe to run anytime.

  async repushAll() {
    if (this.repushing) return;
    this.repushing    = true;
    this.repushStatus = 'Re-sending all sessions to Goloka…';

    let already = 0, recovered = 0, failed = 0, skipped = 0;

    // 1) Pending first — these were never acked at all. Another user's queued
    //    sessions are left for their owner (server attributes to the JWT user).
    for (const item of Sessions.getPending()) {
      if (item.user_id && auth.userId && item.user_id !== auth.userId) { skipped++; continue; }
      const key = item.idempotency_key || crypto.randomUUID();
      try {
        const { result, replayed } = await DB.repostSession(item.payload, key);
        this._reportArchive(Sessions.saveRecent(result, item.payload, key));
        Sessions.removePending(item.id);
        replayed ? already++ : recovered++;
      } catch (err) {
        console.warn('[Repush] pending failed:', err.message);
        failed++;
      }
    }

    // 2) Archived sessions, oldest first. Entries predating the archive update
    //    have no stored payload and can't be re-sent — reported, not hidden.
    for (const entry of Sessions.getRecent().slice().reverse()) {
      if (!entry.payload || !entry.idempotency_key) { skipped++; continue; }
      try {
        const { result, replayed } = await DB.repostSession(entry.payload, entry.idempotency_key);
        // Header can be CORS-hidden — fall back to comparing session ids
        // (a replay returns the original id; a recreation gets a new one).
        const isReplay = replayed || (entry.id != null && result && result.id === entry.id);
        isReplay ? already++ : recovered++;
      } catch (err) {
        console.warn('[Repush] archived failed:', err.message);
        failed++;
      }
    }

    this.pendingCount = Sessions.getPending().length;
    if (this.pendingCount === 0 && failed === 0) { this.isOffline = false; this.pendingError = ''; }
    this.archiveCount = Sessions.getRecent().length;

    const total = already + recovered + failed;
    let msg;
    if (total === 0 && skipped === 0) {
      msg = 'Nothing to re-send — no sessions stored on this device yet.';
    } else if (failed === 0 && recovered === 0) {
      msg = `✓ All ${already} session(s) already in Goloka — nothing was lost.`;
    } else {
      msg = `✓ ${already} already registered · ${recovered} recovered · ${failed} failed.`;
    }
    if (skipped > 0) msg += ` (${skipped} session(s) skipped: no stored copy, or queued by another account.)`;
    this.repushStatus = msg;
    this._showToast(msg);
    this.repushing = false;
  },

  // ── Street notes ────────────────────────────────────────
  // Fast street distribution is noted in WhatsApp; goloka reads the notes
  // (pasted text, or screenshots through OCR) and the devotee checks every line
  // before one normal session is submitted.

  openStreet() {
    _streetFiles = [];
    this.streetText      = '';
    this.streetFileCount = 0;
    this.streetError     = '';
    this.streetSteps     = [];
    this.streetRows      = [];
    this._clearStreet();
    this.goto('street');
    if (Catalog.books.length === 0) this._loadBooks();
  },

  setStreetMode(mode) {
    this.streetMode  = mode;
    this.streetError = '';
  },

  onStreetText(e) {
    this.streetText = e.target.value;
  },

  // Screenshots are named and timed in the order they were taken, which is
  // the order the chat was scrolled.
  onStreetFiles(e) {
    _streetFiles = [...e.target.files].sort((a, b) =>
      (a.lastModified - b.lastModified) || a.name.localeCompare(b.name, undefined, { numeric: true }));
    this.streetFileCount = _streetFiles.length;
    this.streetError = '';
  },

  streetCanRead() {
    return this.streetMode === 'text' ? this.streetText.trim() !== '' : this.streetFileCount > 0;
  },

  // Every step is listed up front and ticks off as it finishes, so the devotee
  // always sees what is happening and how much is left.
  async readStreet() {
    if (this.streetBusy || !this.streetCanRead()) return;
    if (!navigator.onLine) {
      this.streetError = 'Reading the notes needs internet. Your WhatsApp messages stay where they are — try again once online.';
      return;
    }
    const shots     = this.streetMode === 'shots';
    const needBooks = Catalog.books.length === 0;
    const labels = [];
    if (needBooks) labels.push('Loading the book list');
    if (shots) _streetFiles.forEach((_, i) => labels.push(`Reading screenshot ${i + 1} of ${_streetFiles.length}`));
    labels.push('Understanding your notes');
    if (shots) labels.push('Preparing your review');
    this.streetSteps      = labels.map((label, i) => ({ label, i }));
    this.streetStepAt     = 0;
    this.streetStepFailed = false;
    this.streetBusy       = true;
    this.streetError = '';

    const step = async work => {
      this.streetElapsed = 0;
      const out = await work();
      this.streetStepAt += 1;
      return out;
    };
    clearInterval(_streetTicker);
    _streetTicker = setInterval(() => { this.streetElapsed += 1; }, 1000);
    try {
      if (needBooks) await step(() => this._loadBooks());
      let parsed, crops = null;
      if (!shots) {
        parsed = await step(() => DB.streetParse({ text: this.streetText }));
      } else {
        const pages = [];
        for (const file of _streetFiles) pages.push(await step(() => DB.streetOcr(file)));
        parsed = await step(() => DB.streetParse({ pages: pages.map(p => p.lines.map(l => l.text)) }));
        crops  = await step(() => Street.crops(_streetFiles, pages, parsed.lines));
      }
      this.streetSteps       = [];
      this.streetRows        = Street.toRows(parsed.lines, crops);
      this.streetMoneyEdited = false;
      this.streetNoteEdited  = false;
      this.streetReplaceAsk  = false;
      this.streetMoneyOpen   = false;
      this._openFirstStreetProblem();
      this._saveStreet();
      this.streetNote        = Street.notes(this.streetRows);
      this._refreshStreetMoney();
      this.goto('street-review');
    } catch (err) {
      this.streetStepFailed = true;
      if (err.authExpired) { this._showLogin(); return; }
      // fetch() itself failing (no status) means the connection dropped, not that
      // the server refused: "Failed to fetch" tells a devotee nothing.
      this.streetError = !err.status && /fetch|network|load failed/i.test(err.message || '')
        ? 'The connection to the server was lost while it was working. Check your internet and try again.'
        : err.message || 'Could not read the notes.';
    } finally {
      clearInterval(_streetTicker);
      this.streetBusy = false;
    }
  },

  streetStepState(i) {
    if (i < this.streetStepAt) return 'done';
    if (i > this.streetStepAt) return 'wait';
    return this.streetStepFailed ? 'fail' : this.streetBusy ? 'run' : 'wait';
  },

  streetCurrentStep() {
    return this.streetSteps[this.streetStepAt]?.label || '';
  },

  streetStepLabel(s) {
    return this.streetStepState(s.i) === 'run' && this.streetElapsed >= 3 ? `${s.label} · ${this.streetElapsed} s` : s.label;
  },

  // Back to the form after a failed read, notes and screenshots kept.
  closeStreetSteps() {
    this.streetSteps = [];
    this.streetError = '';
  },

  _refreshStreetMoney() {
    if (this.streetMoneyEdited) return;
    const m = Street.money(this.streetRows);
    const fmt = c => (c ? (c / 100).toFixed(2) : '');
    this.streetCash  = fmt(m.Cash);
    this.streetCard  = fmt(m.Card);
    this.streetOther = fmt(m.Other);
  },

  // Rows are replaced, never mutated in place, so Sprae re-renders the row.
  // A JSON copy: structuredClone can't copy Sprae's reactive proxies.
  _patchStreetRow(id, fn) {
    this.streetRows = this.streetRows.map(r => (r.id === id ? fn(JSON.parse(JSON.stringify(r))) : r));
    this._afterStreetChange();
  },

  _afterStreetChange() {
    this._refreshStreetMoney();
    if (!this.streetNoteEdited) this.streetNote = Street.notes(this.streetRows);
    this._saveStreet();
  },

  // After a Confirm, the next line still needing an answer is selected; the
  // list itself only changes once the devotee has confirmed.
  _selectNextStreetProblem(id) {
    const at = this.streetRows.findIndex(r => r.id === id);
    const isProblem = r => r.id !== id && ['fix', 'check'].includes(Street.state(r));
    const next = this.streetRows.slice(at + 1).find(isProblem) || this.streetRows.find(isProblem);
    if (next && this.streetFilter !== 'all' && Street.state(next) !== this.streetFilter) this.streetFilter = Street.state(next);
    if (!next && this.streetVisibleRows().length === 0) this.streetFilter = 'all';
    if (next) this.streetSelected = next.id;
    else this.closeStreetDetail();
  },

  _openFirstStreetProblem() {
    const first = ['fix', 'check'].find(st => this.streetCount(st) > 0);
    this.streetFilter   = first || 'all';
    // Side by side on a computer the first problem is shown; on a phone a sheet
    // popping up on arrival would hide the list, so nothing opens by itself.
    const wide = matchMedia('(min-width: 900px)').matches;
    this.streetSelected = first && wide ? this.streetRows.find(r => Street.state(r) === first).id : null;
  },

  _patchStreetBook(rowId, key, fn) {
    this._patchStreetRow(rowId, r => {
      r.books = r.books.map(b => (b.key === key ? fn(b) : b));
      return r;
    });
  },

  streetCount(state) { return this.streetRows.filter(r => Street.state(r) === state).length; },
  streetBlocked() { return this.streetRows.filter(r => Street.problem(r)).length; },
  streetBooks()   { return Street.bookCount(this.streetRows); },
  streetMoneyCents() { return _toCents(this.streetCash) + _toCents(this.streetCard) + _toCents(this.streetOther); },
  streetState(row) { return Street.state(row); },

  // Segmented control: always the same four segments, so it never shifts.
  streetSegments() {
    return [['fix', 'To fix'], ['check', 'To check'], ['ready', 'Ready'], ['all', 'All']]
      .map(([key, label]) => ({ key, label, count: key === 'all' ? this.streetRows.length : this.streetCount(key) }));
  },

  setStreetFilter(key) {
    this.streetFilter = key;
    this._saveStreet();
  },

  // "All" lists every counted line; lines left out get their own section.
  streetVisibleRows() {
    if (this.streetFilter === 'all') return this.streetRows.filter(r => Street.state(r) !== 'off');
    return this.streetRows.filter(r => Street.state(r) === this.streetFilter);
  },

  streetOffRows() { return this.streetRows.filter(r => Street.state(r) === 'off'); },

  streetEmptyText() {
    return { fix: 'Nothing to fix.', check: 'Nothing to check.', ready: 'No line is ready yet.' }[this.streetFilter] || 'No lines.';
  },

  selectStreetRow(row) {
    if (!this.streetSelected && !this._streetWide()) this._pushSheet();
    this.streetSelected = row.id;
  },
  closeStreetDetail() {
    if (this._streetWide() || !this._popSheet()) this.streetSelected = null;
  },

  // ── Sheets and the phone's back button ──
  // Each open sheet is a history entry, so Back closes it instead of leaving
  // the site. Closing from the page goes through history.back() too, so the
  // entries never pile up; popstate then closes whichever sheet is on top.

  _streetWide() { return matchMedia('(min-width: 900px)').matches; },

  _pushSheet() { history.pushState({ sheet: true }, ''); },

  _popSheet() {
    if (!history.state?.sheet) return false;
    history.back();
    return true;
  },

  _streetSheetOpen() {
    return !!(this.streetPickerFor || this.streetMoneyOpen || (this.streetSelected && !this._streetWide()));
  },

  closeTopSheet() {
    if (this.streetPickerFor) this.streetPickerFor = null;
    else if (this.streetMoneyOpen) this.streetMoneyOpen = false;
    else if (!this._streetWide()) this.streetSelected = null;
  },
  streetSelectedRows() { return this.streetRows.filter(r => r.id === this.streetSelected); },

  streetIcon(name)       { return Street.icon(name); },
  streetStatusIcon(row)  { return Street.icon('status-' + Street.state(row)); },
  streetStatusText(row)  { return Street.statusText(row); },

  streetRowTitle(row) {
    if (!row.books.length) return Street.state(row) === 'off' ? (row.reason || 'Not counted') : 'Money only';
    return row.books.map(b => (b.qty > 1 ? b.qty + ' × ' : '') + (catalogBook(b.pendingId || b.bookId)?.title || 'Choose a book')).join(' + ');
  },

  streetRowSub(row) {
    const lines = row.books.map(b => Street.bookLine(b.pendingId ? { ...b, bookId: b.pendingId, langPicked: true } : b)).filter(Boolean);
    return [row.written.join(' + '), ...lines].join(' · ');
  },

  // ── Staged choices: pick, see before → after, then Confirm ──

  streetPending(row) { return row.books.some(b => b.pendingId); },

  _applyStreetRow(r) {
    return {
      ...r,
      books: r.books.map(b => {
        if (b.pendingId) return { ...b, bookId: b.pendingId, pendingId: null, langPicked: true };
        if (b.bookId && b.languageOpen && !b.langPicked) return { ...b, langPicked: true };
        return b;
      }),
    };
  },

  // Confirm on a line with nothing to answer simply moves on; on a money-only
  // line it accepts the money as given with no book.
  confirmStreetRow(row) {
    this._patchStreetRow(row.id, r => ({ ...this._applyStreetRow(r), moneyOk: r.books.length === 0 }));
    this._selectNextStreetProblem(row.id);
  },

  streetCanConfirm(row) {
    return !row.counted || row.books.every(b => b.pendingId || catalogBook(b.bookId));
  },

  streetConfirmLabel(row) {
    if (!this.streetCanConfirm(row)) return 'Choose a book first';
    if (this.streetPending(row)) return 'Confirm change';
    if (row.books.some(b => b.languageOpen && !b.langPicked)) return 'Confirm suggestion';
    return 'Next';
  },

  undoStreetRow(row) {
    this._patchStreetRow(row.id, r => ({ ...r, books: r.books.map(b => ({ ...b, pendingId: null })) }));
  },

  // Why Submit is still disabled, in words; '' when it isn't.
  streetBlockedReason() {
    const pending = this.streetRows.filter(r => this.streetPending(r)).length;
    if (pending) return `${pending} ${pending === 1 ? 'change' : 'changes'} to confirm`;
    const book = this.streetRows.filter(r => r.counted && r.books.some(b => !catalogBook(b.bookId))).length;
    if (book) return `${book} ${book === 1 ? 'line needs' : 'lines need'} a book`;
    const lang = this.streetBlocked();
    if (lang) return `${lang} ${lang === 1 ? 'line needs' : 'lines need'} a language`;
    return '';
  },

  streetMoneyText(row) {
    const fmt = c => '$' + (c % 100 ? (c / 100).toFixed(2) : c / 100);
    return row.payments.map(p => `${fmt(p.amount_cents)} ${p.method.toLowerCase()}`).join(' + ') || (row.otherNote ? 'other' : '—');
  },

  streetMoneyTotals() {
    const cell = (label, v) => {
      const c = _toCents(v);
      return c ? `${label} $${c % 100 ? (c / 100).toFixed(2) : c / 100}` : '';
    };
    return [cell('Cash', this.streetCash), cell('Card', this.streetCard), cell('Other', this.streetOther)].filter(Boolean).join(' · ') || 'No money';
  },

  openStreetMoney() {
    this._pushSheet();
    this.streetMoneyOpen = true;
  },
  closeStreetMoney() {
    if (!this._popSheet()) this.streetMoneyOpen = false;
  },

  // A "maybe the same message" row the devotee confirms is a repeat.
  dismissStreetDuplicate(row) {
    this._patchStreetRow(row.id, r => ({ ...r, duplicate: '', reason: 'Same message on two screenshots' }));
  },

  streetTitle(b)  { return catalogBook(b.bookId)?.title || ''; },
  catalogBookFor(b) { return catalogBook(b.pendingId || b.bookId); },
  streetCover(b)  { return Street.coverKey(catalogBook(b.bookId)); },
  streetCoverPill(k) { return Street.coverPill(k); },

  // The same work in other languages and covers, named in full so the devotee
  // sees exactly which book they pick.
  streetEditions(b) {
    return Street.editions(b).map(e => ({
      id: e.id,
      label: Street.editionText(e, this.langLabel.bind(this)),
    }));
  },

  streetEditionCaption(b) {
    if (b.languageOpen && !b.langPicked) return 'The language wasn\'t written — which edition?';
    if (Street.stackSizeOpen(b)) return 'The size wasn\'t written — which stack?';
    return 'Edition';
  },

  // The edition that will be used: the staged one, else the current one.
  streetEditionChosen(b, id) { return (b.pendingId || b.bookId) === id; },
  streetEditionSuggested(b, id) { return b.languageOpen && !b.langPicked && b.bookId === id; },
  streetEditionText(id) { return Street.editionText(catalogBook(id), this.langLabel.bind(this)); },

  // Choosing only stages the edition: the line keeps its place until Confirm.
  pickStreetEdition(row, b, id) {
    this._patchStreetBook(row.id, b.key, x => ({ ...x, pendingId: id === x.bookId ? null : id }));
  },

  // Money and Other are edited on change, not per keystroke: each edit
  // replaces the row, and re-rendering mid-typing would drop the cursor.
  streetAmount(p) {
    return p.amount_cents ? (p.amount_cents % 100 ? (p.amount_cents / 100).toFixed(2) : String(p.amount_cents / 100)) : '';
  },

  _patchStreetPayments(row, fn) {
    this.streetMoneyEdited = false;
    this._patchStreetRow(row.id, r => ({ ...r, payments: fn(r.payments) }));
  },

  setStreetPayAmount(row, p, value) {
    this._patchStreetPayments(row, list => list.map(x => (x.key === p.key ? { ...x, amount_cents: _toCents(value) } : x)));
  },

  setStreetPayMethod(row, p, method) {
    this._patchStreetPayments(row, list => list.map(x => (x.key === p.key ? { ...x, method } : x)));
  },

  addStreetPayment(row) {
    this._patchStreetPayments(row, list => [...list, { key: Street.newKey(), method: 'Cash', amount_cents: 0 }]);
  },

  removeStreetPayment(row, p) {
    this._patchStreetPayments(row, list => list.filter(x => x.key !== p.key));
  },

  setStreetOther(row, value) {
    this.streetNoteEdited = false;
    this._patchStreetRow(row.id, r => ({ ...r, otherNote: value.trim() }));
  },

  streetQty(row, b, delta) {
    this._patchStreetBook(row.id, b.key, x => ({ ...x, qty: Math.max(1, x.qty + delta) }));
  },

  toggleStreetCounted(row) {
    this._patchStreetRow(row.id, r => ({ ...r, counted: !r.counted }));
  },

  cancelStreetReplace() { this.streetReplaceAsk = false; },

  onStreetMoney(e, method) {
    this['street' + method] = e.target.value;
    this.streetMoneyEdited  = true;
    this._saveStreet();
  },

  onStreetNote(e) {
    this.streetNote       = e.target.value;
    this.streetNoteEdited = true;
    this._saveStreet();
  },

  // ── Street notes: survive a reload ──────────────────────
  // The review is mirrored to localStorage on every change, like the count
  // draft. Crops are the bulk of it; if the phone's storage is full they are
  // dropped and the rows fall back to showing the written text.

  _saveStreet() {
    if (!this.streetRows.length) return;
    const saved = {
      user_id: auth.userId, saved_at: Date.now(), rows: this.streetRows,
      cash: this.streetCash, card: this.streetCard, other: this.streetOther, moneyEdited: this.streetMoneyEdited,
      note: this.streetNote, noteEdited: this.streetNoteEdited, filter: this.streetFilter,
    };
    try {
      localStorage.setItem(CONFIG.STORAGE_KEYS.STREET, JSON.stringify(saved));
    } catch (_) {
      try {
        saved.rows = saved.rows.map(r => ({ ...r, crops: [] }));
        localStorage.setItem(CONFIG.STORAGE_KEYS.STREET, JSON.stringify(saved));
      } catch (_) {}
    }
  },

  _clearStreet() {
    try { localStorage.removeItem(CONFIG.STORAGE_KEYS.STREET); } catch (_) {}
  },

  // Back on the review after a reload, if this user had one open today.
  _restoreStreet() {
    const saved = _readJSON(CONFIG.STORAGE_KEYS.STREET, null);
    if (!saved || !Array.isArray(saved.rows) || !saved.rows.length) return false;
    if (saved.user_id !== auth.userId || Date.now() - saved.saved_at > 24 * 3600 * 1000) {
      this._clearStreet();
      return false;
    }
    this.streetRows        = saved.rows;
    this.streetCash        = saved.cash || '';
    this.streetCard        = saved.card || '';
    this.streetOther       = saved.other || '';
    this.streetMoneyEdited = !!saved.moneyEdited;
    this.streetNote        = saved.note || '';
    this.streetNoteEdited  = !!saved.noteEdited;
    this.streetFilter      = saved.filter || 'all';
    this.streetSelected    = null;
    this.goto('street-review');
    return true;
  },

  // A book the notes missed: a new line, opened on the book list.
  addStreetRow() {
    const row = Street.newRow(this.streetRows);
    this.streetRows = [...this.streetRows, row];
    this._afterStreetChange();
    this.selectStreetRow(row);
    this.openStreetPicker(row, row.books[0]);
  },

  // Opens on the whole catalog (in the row's language when known), so the
  // devotee can browse; the field and chips only narrow it.
  openStreetPicker(row, b) {
    this._pushSheet();
    this.streetPickerFor     = { row: row.id, key: b.key };
    this.streetPickerWritten = row.written.join('  +  ');
    this.streetPickerQuery   = '';
    this.streetPickerLang    = Catalog.languageOf(catalogBook(b.bookId)).split('/')[0];
    this.streetPickerSize    = '';
    this.streetPickerCover   = '';
    this._runStreetPicker();
  },

  _runStreetPicker() {
    this.streetPickerResults = Catalog.filter({
      query: this.streetPickerQuery, language: this.streetPickerLang,
      size: this.streetPickerSize, cover: this.streetPickerCover,
    });
  },

  onStreetPickerInput(e) {
    this.streetPickerQuery = e.target.value;
    this._runStreetPicker();
  },

  streetPickerLanguages() { return Catalog.languages(); },

  closeStreetPicker() {
    if (!this._popSheet()) this.streetPickerFor = null;
  },

  // Staged like an edition: before → after shows until the devotee confirms.
  chooseStreetBook(book) {
    const { row, key } = this.streetPickerFor;
    this._patchStreetBook(row, key, x => ({ ...x, pendingId: book.id === x.bookId ? null : book.id }));
    this.closeStreetPicker();
  },

  streetPickerChosen(book) {
    const { row, key } = this.streetPickerFor || {};
    const b = this.streetRows.find(r => r.id === row)?.books.find(x => x.key === key);
    return !!b && (b.pendingId || b.bookId) === book.id;
  },

  onStreetPickerSelect(e, which) {
    this['streetPicker' + which] = e.target.value;
    this._runStreetPicker();
  },

  // The cart is loaded from the reviewed rows and sent by the normal
  // submitSession, so offline queueing, idempotency and the archive all apply.
  async submitStreet() {
    if (this.submitting) return;
    if (this.streetBlocked() > 0) {
      this._showToast('Fix the lines marked ✖ and pick the missing languages first.');
      return;
    }
    if (Street.bookCount(this.streetRows) === 0 && this.streetMoneyCents() === 0) {
      this._showToast('Nothing to submit — count a book or enter the money.');
      return;
    }
    const openCount = Sessions.getTotalBooks() > 0 && !Sessions.hasRecordOf(Sessions.getIdempotencyKey());
    if (openCount && !this.streetReplaceAsk) {
      this.streetReplaceAsk = true;
      return;
    }
    this.streetReplaceAsk = false;

    const rows = this.streetRows;
    Sessions.clear();
    for (const r of rows) {
      if (!r.counted) continue;
      for (const b of r.books) {
        const book = catalogBook(b.bookId);
        Sessions.setQty(book.id, Sessions.getQty(book.id) + b.qty, book);
      }
    }
    this.methodDollars   = { ..._emptyMethodDollars(), Cash: this.streetCash, Card: this.streetCard, Other: this.streetOther };
    this.splitOpen       = true;
    this.allMethodsOpen  = true;
    this.totalDollars    = '';
    this.sessionLocation = '';
    this.sessionNote     = this.streetNote.trim();
    this._syncCollected();
    this._syncTotals();
    this._saveDraft();

    await this.submitSession();

    if (this.step === 'confirm') {
      const examples = Street.learnExamples(rows);
      if (examples.length) DB.streetLearn(examples).catch(err => console.warn('[street] learn failed:', err.message));
    } else if (this.step === 'street-review') {
      // Not sent but kept safe in the pending queue, like any failed submit.
      this.goto('landing');
    }
    this._clearStreet();
    this.streetRows = [];
    _streetFiles = [];
  },

  // ── Toast ──────────────────────────────────────────────

  _showToast(msg) {
    this.toastText    = msg;
    this.toastVisible = true;
    clearTimeout(_toastTimer);
    _toastTimer = setTimeout(() => { this.toastVisible = false; }, 4500);
  },

  // ── Init ───────────────────────────────────────────────

  async init() {
    // Returning from the Google OAuth redirect lands here with #token=… in the
    // URL fragment; capture() stores it and scrubs the fragment from history.
    auth.capture();
    const authMsg = auth.takeMessage();
    if (!auth.active) {
      this._showLogin();
      this.authError = authMsg;
      return;
    }
    await this._postLogin();
  },

  // Everything that needs a logged-in user: permission gate, catalog load,
  // draft recovery, and the pending-queue flush.
  async _postLogin() {
    if (!auth.can('sankirtan:view')) {
      auth.clear();
      this._showLogin();
      this.authError = 'This account has no book-distribution access — ask your sankirtan leader for the Book Distributor role.';
      return;
    }
    this.userName = auth.displayName();
    let lastStep = null;
    try { lastStep = localStorage.getItem(CONFIG.STORAGE_KEYS.LAST_STEP); } catch (_) {}
    this.goto('landing');

    // Cached catalog first, so the draft is back before the landing screen can be
    // tapped — a slow network fetch here once let "Start" wipe an unsubmitted count.
    this.catalogLoading = true;
    const bookResult = await Catalog.loadBooks(false);
    this._refreshLanguages();
    this.catalogLoading = false;

    // Recover any in-progress count that survived a reload / tab eviction
    // (iOS Safari discards backgrounded tabs on screen-lock). The count loads
    // even under a street review, so submitting the review still asks to replace it.
    this._restoreDraft();
    this._restoreStreet();
    // A reload from the list comes back to the list, counted books or not.
    if (this.step === 'landing' && (lastStep === 'books' || lastStep === 'collection')) this.startSession();

    if (bookResult.source === 'cache') this.refreshCatalog();
    if (bookResult.source === 'empty') {
      this.catalogNotice = 'Could not load book catalog — check your connection.';
    }

    // Count pending submissions and the on-device submitted archive, then
    // flush anything queued (e.g. sessions saved while signed out).
    this.pendingCount = Sessions.getPending().length;
    this.archiveCount = Sessions.getRecent().length;
    if (this.pendingCount > 0) {
      this.isOffline = true;
      this.retryPending();
    }

    this.loadHomeStats();   // not awaited — the home screen fills in as it lands
    this.loadLeaderboardSwitch();
  },

  // Five quick taps on the title: viewport numbers for debugging the phone, as
  // a plain alert so they can be screenshotted.
  headerTap() {
    const now = Date.now();
    _headerTaps = now - _headerTapAt < 400 ? _headerTaps + 1 : 1;
    _headerTapAt = now;
    if (_headerTaps < 5) return;
    _headerTaps = 0;
    const vv  = window.visualViewport;
    const cs  = getComputedStyle(document.documentElement);
    const bar = document.querySelector('.totals-bar');
    const r   = bar && bar.getBoundingClientRect();
    alert([
      `build ${BUILD}`,
      `standalone ${this.isStandalone}`,
      `screen ${screen.width}×${screen.height}`,
      `inner ${innerWidth}×${innerHeight}  client ${document.documentElement.clientHeight}`,
      `vv ${vv ? `${Math.round(vv.height)} top ${Math.round(vv.offsetTop)} scale ${vv.scale.toFixed(2)}` : 'none'}`,
      `safe-area top ${cs.getPropertyValue('--sat').trim()} bottom ${cs.getPropertyValue('--sab').trim()}`,
      `vv-bottom ${cs.getPropertyValue('--vv-bottom').trim() || '0px'}  kb-open ${document.documentElement.classList.contains('kb-open')}`,
      `books ${this.totalBooks}  step ${this.step}  scrollY ${Math.round(scrollY)}  doc ${document.documentElement.scrollHeight}`,
      `bar ${r ? `top ${Math.round(r.top)} bottom ${Math.round(r.bottom)} h ${Math.round(r.height)}` : 'absent'}`,
      navigator.userAgent,
    ].join('\n'));
  },

  // Initials for the header avatar: first letters of the display name. "+" splits
  // too — logins before goloka's %20 fix cached names like "Luv+Prabhu".
  userInitials() {
    return (this.userName || '')
      .split(/[\s&+]+/)
      .filter(Boolean)
      .slice(0, 2)
      .map(w => w[0].toUpperCase())
      .join('');
  },
});

// Boot
document.addEventListener('DOMContentLoaded', () => state.init());

// ── Auto-sync ──────────────────────────────────────────────
// Flush the pending queue whenever the device regains connectivity, so a queued
// session doesn't sit until someone taps "Retry". Each pending item carries an
// idempotency key, so a re-send can never create a duplicate row in Goloka.
let _autoSyncing = false;
async function _autoSync() {
  if (_autoSyncing || !navigator.onLine || state.pendingCount === 0) return;
  _autoSyncing = true;
  try { await state.retryPending(); }
  finally { _autoSyncing = false; }
}
window.addEventListener('popstate', () => state.closeTopSheet());
window.addEventListener('online', () => { _autoSync(); state.refreshCatalog(); });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') { _autoSync(); state.refreshCatalog(); state.loadLeaderboardSwitch(); }
  // 'hidden' fires right before iOS Safari backgrounds/evicts the tab on
  // screen-lock — flush the in-progress count to disk before it can be lost.
  else state._saveDraft({ passive: true });
});
// pagehide is the last reliable beat before the page is frozen/discarded.
window.addEventListener('pagehide', () => state._saveDraft({ passive: true }));

// ── Visible viewport ───────────────────────────────────────
// iOS leaves fixed-bottom elements behind the keyboard (the number pad has no
// Done key), which hid the totals bar and its Next button while keying in.
// Bottom-anchored UI follows --vv-bottom: the keyboard's height, or 0.
// iOS reports stale viewport numbers after a home-screen app resumes or
// rotates (WebKit 218983) and updates innerHeight a beat after the keyboard
// event (WebKit 226689), so the offset only applies while a field can type,
// implausible readings count as 0, and every viewport change re-syncs.
let _vvBottom = -1;
function _typing() {
  const el = document.activeElement;
  if (!el) return false;
  if (el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable) return true;
  return el.tagName === 'INPUT' && !/^(button|checkbox|radio|submit|reset|file|range|color)$/.test(el.type);
}
function _syncViewport() {
  const vv = window.visualViewport;
  let kb = 0;
  if (vv && _typing() && vv.scale <= 1.01 && vv.height >= 150) {
    kb = Math.max(0, Math.round(innerHeight - vv.height - vv.offsetTop));
    if (kb > innerHeight * 0.6) kb = 0;
  }
  if (kb === _vvBottom) return;
  _vvBottom = kb;
  document.documentElement.style.setProperty('--vv-bottom', kb + 'px');
  document.documentElement.classList.toggle('kb-open', kb > 0);
}
function _syncViewportSoon() {
  _syncViewport();
  for (const ms of [50, 300, 600]) setTimeout(_syncViewport, ms);
}
window.visualViewport?.addEventListener('resize', _syncViewport);
window.visualViewport?.addEventListener('scroll', _syncViewport);
window.addEventListener('resize', _syncViewport);
window.addEventListener('orientationchange', _syncViewportSoon);
window.addEventListener('pageshow', _syncViewportSoon);
document.addEventListener('focusin', _syncViewportSoon);
document.addEventListener('focusout', _syncViewportSoon);
document.addEventListener('visibilitychange', _syncViewportSoon);
_syncViewport();

// ── Pull to reload ─────────────────────────────────────────
// The browser's own pull-to-refresh is off (overscroll-behavior) because it
// fired on any scroll that reached the top. This one only starts from a page
// already at rest at the top, never inside a sheet or a scrolled panel.
const PTR_THRESHOLD = 120;
let _ptrStartY = null;

function _insideScrolled(el) {
  for (; el && el !== document.body; el = el.parentElement) {
    if (el.scrollTop > 0) return true;
  }
  return false;
}

document.addEventListener('touchstart', e => {
  const canPull = window.scrollY <= 0 && !state.langSheetOpen && !state.summaryOpen
    && !state._streetSheetOpen()
    && !e.target.closest('input, textarea, select, .sn-detail, .sn-sheet, .sheet')
    && !_insideScrolled(e.target);
  _ptrStartY = canPull ? e.touches[0].clientY : null;
}, { passive: true });
document.addEventListener('touchmove', e => {
  if (_ptrStartY === null) return;
  const armed = window.scrollY <= 0 && e.touches[0].clientY - _ptrStartY > PTR_THRESHOLD;
  if (armed !== state.ptrArmed) state.ptrArmed = armed;
}, { passive: true });
document.addEventListener('touchend', () => {
  const armed = state.ptrArmed;
  _ptrStartY = null;
  state.ptrArmed = false;
  if (armed) state.reloadApp();
});
document.addEventListener('touchcancel', () => { _ptrStartY = null; state.ptrArmed = false; });

// ── Home-screen app ────────────────────────────────────────
if (state.isStandalone) {
  // iOS can leave the viewport shifted after the keyboard closes, so taps land
  // off the buttons they're aimed at; a 1px scroll nudge realigns it.
  document.addEventListener('focusout', e => {
    if (!e.target.matches('input, textarea')) return;
    setTimeout(() => {
      const y = window.scrollY;
      window.scrollTo({ top: y + 1, behavior: 'instant' });
      window.scrollTo({ top: y, behavior: 'instant' });
    }, 50);
  });
}