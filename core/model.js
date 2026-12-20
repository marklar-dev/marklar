/* Marklar Core - model.js
   Dependencies: yjs
   The model of the text of a document.

   One Y.Doc with one Y.Text is the ONLY owner of the text.  Everything else is
   derived from its events:

     index     the lengths of the lines (the text is not kept here), kept in
               chunks with the sum of every chunk; it follows the delta of Yjs
     anchors   the relative positions of Yjs for the caret and the bounds of a
               window; they survive an update without a search in the document
     gate      the only place that decides whether the document may be written
               (the role of the participant lives here)
     history   the UndoManager of Yjs; a step carries our record of the place
               of the caret and of the view (the meta of the step)

   The full text is materialized only by text() - the export and the parse of
   the core.  A write, a read of a range and a move over the lines never build
   the whole string. */
const { Y } = require('./yjs.js');
const { splitLines } = require('./text.js');

/** The origin of a write of the gateway: the history tracks it. */
const ORIGIN_LOCAL = null;
/** The origin of a write that is not a step of the history. */
const ORIGIN_UNTRACKED = 'untracked';
/** The origin of an update that comes from another replica. */
const ORIGIN_REMOTE = 'remote';

const ROLE_EDITOR = 'editor';
const ROLE_VIEWER = 'viewer';

const CHUNK = 512;

/** The bounds of the history: the steps it may hold, and the text of the
    deletions those steps keep alive.  A step of the history of Yjs holds the
    text it deleted (the tombstone is kept while the step lives), so an
    unbounded history grows with every edit of a long session. */
const HISTORY_STEPS = 1000;
const HISTORY_BYTES = 32 * 1048576;

/** The structs of a client that the ranges cover, in the store of the document. */
function structsOfRanges(doc, client, ranges, f) {
  const structs = doc.store.clients.get(client);
  if (!structs || !structs.length) return;
  const end = structs[structs.length - 1].id.clock + structs[structs.length - 1].length;
  for (const r of ranges) {
    if (r.clock + r.len > end) continue;
    let lo = 0, hi = structs.length - 1, at = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (structs[mid].id.clock <= r.clock) { at = mid; lo = mid + 1; } else hi = mid - 1;
    }
    if (structs[at].id.clock + structs[at].length <= r.clock) at++;
    for (let i = at; i < structs.length; i++) {
      const s = structs[i];
      if (s.id.clock >= r.clock + r.len) break;
      f(s);
    }
  }
}

/** The parts of [a, b) that the ranges cover and no live range covers. */
function freeParts(ranges, live, a, b) {
  const out = [];
  for (const r of ranges) {
    const p = Math.max(a, r.clock), q = Math.min(b, r.clock + r.len);
    if (q <= p) continue;
    let segs = [[p, q]];
    for (const l of live) {
      const next = [];
      for (const sg of segs) {
        if (l[1] <= sg[0] || l[0] >= sg[1]) { next.push(sg); continue; }
        if (l[0] > sg[0]) next.push([sg[0], l[0]]);
        if (l[1] < sg[1]) next.push([l[1], sg[1]]);
      }
      segs = next;
      if (!segs.length) break;
    }
    for (const sg of segs) out.push(sg);
  }
  return out;
}

/** A struct is cut in two at diff: the right part starts at clock + diff (the
    split of Yjs, which is not exported). */
function cutStruct(tr, s, diff) {
  const id = s.id;
  const right = new Y.Item(Y.createID(id.client, id.clock + diff), s, Y.createID(id.client, id.clock + diff - 1),
    s.right, s.rightOrigin, s.parent, s.parentSub, s.content.splice(diff));
  if (s.deleted) right.markDeleted();
  if (s.keep) right.keep = true;
  if (s.redone !== null) right.redone = Y.createID(s.redone.client, s.redone.clock + diff);
  s.right = right;
  if (right.right !== null) right.right.left = right;
  /* the new struct takes its place in the store, right after the part it was cut from */
  const structs = tr.doc.store.clients.get(id.client);
  let lo = 0, hi = structs.length - 1, at = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (structs[mid].id.clock <= id.clock) { at = mid; lo = mid + 1; } else hi = mid - 1;
  }
  structs.splice(at + 1, 0, right);
  tr._mergeStructs.push(right);
  if (s.parentSub !== null && right.right === null) s.parent._map.set(s.parentSub, right);
  s.length = diff;
  return right;
}

/** A tombstone is not kept any more: nothing may read it. */
function keepOff(s) {
  for (let e = s; e !== null && e.keep !== false; e = (e.parent ? e.parent._item : null)) e.keep = false;
}

/** The parts of the plan are cut off their structs and collected. */
function collectParts(doc, plan) {
  if (!plan.length) return;
  doc.transact(tr => {
    for (const rec of plan) {
      let cur = rec.struct;
      for (const [p, q] of rec.parts) {
        if (!cur) break;
        if (cur.id.clock < p) cur = cutStruct(tr, cur, p - cur.id.clock);
        if (cur.id.clock + cur.length > q) {
          const rest = cutStruct(tr, cur, q - cur.id.clock);
          keepOff(cur);
          cur.gc(doc.store, false);
          cur = rest;
        } else {
          keepOff(cur);
          cur.gc(doc.store, false);
          cur = null;
        }
      }
    }
  });
}

/** The text (in code units) the deletions of a step keep alive. */
function stepText(doc, si) {
  let n = 0;
  si.deletions.clients.forEach((ranges, client) => {
    structsOfRanges(doc, client, ranges, s => {
      if (s instanceof Y.Item && s.content instanceof Y.ContentString) n += s.content.str.length;
    });
  });
  return n;
}

/** The ranges (by client) the deletions of the steps that stay cover. */
function liveRanges(steps) {
  const out = new Map();
  for (const si of steps) {
    si.deletions.clients.forEach((ranges, client) => {
      let list = out.get(client);
      if (!list) out.set(client, list = []);
      for (const r of ranges) list.push([r.clock, r.clock + r.len]);
    });
  }
  for (const [client, list] of out) {
    list.sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const r of list) {
      const last = merged[merged.length - 1];
      if (last && r[0] <= last[1]) { if (r[1] > last[1]) last[1] = r[1]; }
      else merged.push(r);
    }
    out.set(client, merged);
  }
  return out;
}

/** A step leaves the history for good: the text it deleted is not kept any
    more.  The tombstones of two steps merge in the store, so a tombstone is
    cut: the part no step which stays needs is collected, the part a step
    needs stays with its text (the step can still undo it). */
function dropStep(doc, si, live) {
  const byStruct = new Map();
  si.deletions.clients.forEach((ranges, client) => {
    const liveList = live.get(client) || [];
    structsOfRanges(doc, client, ranges, s => {
      if (!(s instanceof Y.Item) || !s.deleted) return;
      const parts = freeParts(ranges, liveList, s.id.clock, s.id.clock + s.length);
      if (!parts.length) return;
      const rec = byStruct.get(s);
      if (rec) for (const pt of parts) rec.parts.push(pt);
      else byStruct.set(s, { struct: s, parts: parts.slice() });
    });
  });
  const plan = [];
  for (const rec of byStruct.values()) {
    rec.parts.sort((x, y) => x[0] - y[0]);
    const merged = [];
    for (const pt of rec.parts) {
      const last = merged[merged.length - 1];
      if (last && pt[0] <= last[1]) { if (pt[1] > last[1]) last[1] = pt[1]; }
      else merged.push(pt);
    }
    plan.push({ struct: rec.struct, parts: merged });
  }
  collectParts(doc, plan);
}

/** The lengths of the lines of a text (a line holds its terminator). */
function lensOf(text) {
  const out = [];
  let pos = 0;
  for (;;) {
    const nl = text.indexOf('\n', pos);
    if (nl < 0) { out.push(text.length - pos); break; }
    out.push(nl - pos + 1);
    pos = nl + 1;
  }
  return out;
}

/**
 * The index of the lines: the length of every line (with its terminator), in
 * chunks of CHUNK lines with the sum of the chunk.  It answers "which line
 * holds this offset" and "where does this line start" without touching the
 * text, and it follows a change of the text by a splice of the affected lines.
 */
class LineIndex {
  constructor() { this.chunks = [{ lens: [0], sum: 0 }]; this.lines = 1; this.total = 0; }

  lineCount() { return this.lines; }
  length() { return this.total; }
  lineLen(i) { const f = this._locate(i); return this.chunks[f.c].lens[f.k]; }
  lineStart(i) { return this._locate(i).off; }
  lineEnd(i) { const f = this._locate(i); return f.off + this.chunks[f.c].lens[f.k]; }

  /** The line that holds the offset; the offset at a line start belongs to the line that starts there. */
  lineOf(offset) {
    if (offset <= 0) return 0;
    let line = 0, off = 0;
    for (let c = 0; c < this.chunks.length; c++) {
      const ch = this.chunks[c], last = c === this.chunks.length - 1;
      if (offset < off + ch.sum || last) {
        let o = off;
        for (let k = 0; k < ch.lens.length; k++) {
          if (offset < o + ch.lens[k] || k === ch.lens.length - 1) return line + k;
          o += ch.lens[k];
        }
      }
      line += ch.lens.length; off += ch.sum;
    }
    return this.lines - 1;
  }

  _locate(i) {
    if (!(i >= 0)) i = 0;
    let line = 0, off = 0;
    for (let c = 0; c < this.chunks.length; c++) {
      const ch = this.chunks[c];
      if (i < line + ch.lens.length) {
        let o = off;
        for (let k = 0; k < i - line; k++) o += ch.lens[k];
        return { c, k: i - line, off: o };
      }
      line += ch.lens.length; off += ch.sum;
    }
    const c = this.chunks.length - 1, ch = this.chunks[c];
    return { c, k: ch.lens.length - 1, off: this.total - ch.lens[ch.lens.length - 1] };
  }

  _linesBefore(c) {
    let n = 0;
    for (let i = 0; i < c; i++) n += this.chunks[i].lens.length;
    return n;
  }

  /** Replaces the lines from..to (both included) by the given lengths. */
  splice(from, to, lens) {
    if (from > to) return;
    if (from < 0) from = 0;
    const a = this._locate(from);
    const b = this._locate(Math.min(to, this.lines - 1));
    const base = this._linesBefore(a.c);
    const flat = [];
    for (let c = a.c; c <= b.c; c++) {
      const src = this.chunks[c].lens;
      for (let k = 0; k < src.length; k++) flat.push(src[k]);
    }
    const i0 = from - base, i1 = Math.min(to, this.lines - 1) - base;
    let removed = 0, removedSum = 0;
    for (let k = i0; k <= i1; k++) { removed++; removedSum += flat[k]; }
    const next = flat.slice(0, i0);
    for (const l of lens) next.push(l);
    for (let k = i1 + 1; k < flat.length; k++) next.push(flat[k]);
    const chunks = [];
    for (let i = 0; i < next.length; i += CHUNK) {
      const part = next.slice(i, i + CHUNK);
      let s = 0;
      for (const v of part) s += v;
      chunks.push({ lens: part, sum: s });
    }
    if (!chunks.length) chunks.push({ lens: [0], sum: 0 });
    let addedSum = 0;
    for (const v of lens) addedSum += v;
    this.chunks.splice(a.c, b.c - a.c + 1, ...chunks);
    this.lines += lens.length - removed;
    this.total += addedSum - removedSum;
  }

  /** The lengths of all the lines (a check of the stands; it walks the index). */
  lens() {
    const out = [];
    for (const ch of this.chunks) for (const v of ch.lens) out.push(v);
    return out;
  }
}

/** The order of the edits of one change: they are applied from the end, a
    deletion before an insertion at the same place. */
function sortEdits(list) {
  return list.slice().sort((a, b) => (b.start - a.start) || ((b.end - b.start) - (a.end - a.start)));
}

class Model {
  /**
   * @param {object} [opts]
   * @param {string} [opts.text] the initial text
   * @param {'editor'|'viewer'} [opts.role] the role of the participant
   * @param {number} [opts.captureTimeout] the pause that ends a step of typing
   */
  constructor(opts = {}) {
    this.doc = new Y.Doc();
    /* the name of the text is the one of a room of the server (room::TEXT_NAME):
       the document of the editor is the replica of the room */
    this.ytext = this.doc.getText('content');
    this.index = new LineIndex();
    this.role = opts.role === ROLE_VIEWER ? ROLE_VIEWER : ROLE_EDITOR;
    this.version = 0;
    this._listeners = new Set();
    this._pendingMeta = null;
    this._popped = null;
    this._undone = new WeakMap();  // the record of the view of the steps of the redo stack
    this._step = null;            // 'undo' | 'redo' while a step of the history is applied
    this.history = new Y.UndoManager(this.ytext, {
      captureTimeout: opts.captureTimeout == null ? 1200 : opts.captureTimeout,
      trackedOrigins: new Set([ORIGIN_LOCAL])
    });
    /* the bounds of the history and what it holds */
    this.historySteps = opts.historySteps == null ? HISTORY_STEPS : opts.historySteps;
    this.historyBytes = opts.historyBytes == null ? HISTORY_BYTES : opts.historyBytes;
    this._histBytes = 0;         // the text the steps of the history keep alive
    this._histDropped = 0;       // the steps that left the undo stack (a mark counts them)
    this._stepBytes = new WeakMap();
    /* The manager empties its stacks itself (a new step drops the redo stack):
       the steps that leave it that way are ours to forget as well - the text
       they deleted is not kept any more. */
    const manager = this.history;
    const clearOfManager = manager.clear.bind(manager);
    manager.clear = (clearUndo = true, clearRedo = true) => {
      this._forgetSteps(clearUndo ? manager.undoStack.slice() : [], clearRedo ? manager.redoStack.slice() : []);
      clearOfManager(clearUndo, clearRedo);
    };
    /* a step is added by a change; a change that comes while the last step is
       still being captured grows that step instead of adding one */
    const onStackItem = ev => {
      const si = ev.stackItem;
      const bytes = stepText(this.doc, si);
      this._histBytes += bytes - (this._stepBytes.get(si) || 0);
      this._stepBytes.set(si, bytes);
      this._trimHistory();
    };
    this.history.on('stack-item-added', ev => {
      if (this._pendingMeta) ev.stackItem.meta.set('view', this._pendingMeta);
      this._pendingMeta = null;
      onStackItem(ev);
    });
    this.history.on('stack-item-updated', onStackItem);
    this.history.on('stack-item-popped', ev => {
      this._popped = ev.stackItem.meta.get('view') || null;
      /* the step that was undone or redone leaves the history: Yjs drops the
         step itself and keeps the text it deleted for ever - nothing reads it
         any more (the step it becomes on the other stack holds what it needs) */
      this._forgetPopped(ev.stackItem);
    });
    this.ytext.observe((event, tr) => this._onDelta(event, tr));
    if (opts.text) this.load(opts.text);
  }

  /* ---------------- reads ---------------- */

  /** The length of the document in code units of UTF-16 (the unit of Yjs). */
  get length() { return this.index.length(); }
  lineCount() { return this.index.lineCount(); }
  lineStart(i) { return this.index.lineStart(i); }
  lineEnd(i) { return this.index.lineEnd(i); }
  lineOf(offset) { return this.index.lineOf(offset); }
  lineText(i) { return this.read(this.lineStart(i), this.lineEnd(i)); }

  /** The text of a range, read from the items of Y.Text (no full string). */
  read(from, to) {
    if (!(from > 0)) from = 0;
    if (!(to > from)) return '';
    let out = '';
    let pos = 0;
    let n = this.ytext._start;
    while (n !== null && pos < to) {
      if (!n.deleted && n.countable) {
        const c = n.content;
        if (c.constructor === Y.ContentString) {
          const s = c.str, len = s.length;
          if (pos + len > from) out += s.slice(Math.max(0, from - pos), Math.min(len, to - pos));
          pos += len;
        } else {
          pos += n.length;      // an embed: the model does not use them
        }
      }
      n = n.right;
    }
    return out;
  }

  /** The places of a query in the text: one pass over the items, no full string. */
  find(query, opts) { return findInText(this.ytext, query, opts); }

  /** The whole text: the export and the parse of the core, never a write. */
  text() { return this.ytext.toString(); }

  /** Does the text end with a line break? */
  endsWithNewline() { const n = this.length; return n > 0 && this.read(n - 1, n) === '\n'; }

  /** The lines of the text with their places (the tree of the blocks of the core). */
  lines() { return splitLines(this.text()); }

  /* ---------------- the gate ---------------- */

  canWrite() { return this.role === ROLE_EDITOR; }
  setRole(role) { this.role = role === ROLE_VIEWER ? ROLE_VIEWER : ROLE_EDITOR; }

  /** Applies edits {start, end, text} (offsets of the current text).  The
      history keeps one step for the whole call.  Returns false when the gate
      refuses (the participant is a viewer). */
  applyEdit(edits, { track = true } = {}) {
    if (!this.canWrite()) return false;
    const list = sortEdits(Array.isArray(edits) ? edits : [edits]);
    const len = this.ytext.length;
    for (const e of list) {
      if (e.start < 0 || e.end < e.start || e.end > len) throw new RangeError('Invalid edit range ' + e.start + '..' + e.end);
    }
    this.doc.transact(() => {
      for (const e of list) {
        if (e.end > e.start) this.ytext.delete(e.start, e.end - e.start);
        if (e.text) this.ytext.insert(e.start, e.text);
      }
    }, track ? ORIGIN_LOCAL : ORIGIN_UNTRACKED);
    return true;
  }

  /** Is the text the one the model holds?  The model is compared by ranges: the whole
      text is not built for the answer. */
  holds(text) {
    text = String(text);
    const len = this.length;
    if (text.length !== len) return false;
    for (let a = 0; a < len; a += 65536) {
      const b = Math.min(len, a + 65536);
      if (this.read(a, b) !== text.slice(a, b)) return false;
    }
    return true;
  }

  /** Replaces the whole text by one write (the document is opened, a tool
      rewrites it).  With track the step stays in the history. */
  replaceAll(text, { track = true } = {}) {
    if (!this.canWrite()) return false;
    text = String(text);
    const len = this.ytext.length;
    if (this.holds(text)) return true;
    this.doc.transact(() => {
      if (len) this.ytext.delete(0, len);
      if (text) this.ytext.insert(0, text);
    }, track ? ORIGIN_LOCAL : ORIGIN_UNTRACKED);
    return true;
  }

  /** The document is opened: the text is loaded and the history starts empty. */
  load(text) {
    const role = this.role;
    this.role = ROLE_EDITOR;                 // opening a document is not a write of the participant
    this.replaceAll(String(text), { track: false });
    this.role = role;
    this.history.clear();
    this._pendingMeta = null;
    this._popped = null;
    return this;
  }

  /** Groups several writes into one step of the history and one change. */
  transact(fn) { return this.doc.transact(() => fn(this), ORIGIN_LOCAL); }

  /* ---------------- updates of other replicas ---------------- */

  stateVector() { return Y.encodeStateVector(this.doc); }
  encodeUpdate(since) { return Y.encodeStateAsUpdate(this.doc, since || undefined); }
  applyUpdate(update, origin = ORIGIN_REMOTE) { Y.applyUpdate(this.doc, update, origin); }

  /* ---------------- anchors ---------------- */

  /** A relative position for an offset of the text (assoc -1: it sticks to the character before it). */
  anchor(index, assoc = 0) {
    const at = Math.max(0, Math.min(index == null ? 0 : index, this.ytext.length));
    return Y.createRelativePositionFromTypeIndex(this.ytext, at, assoc);
  }
  /** The offset of an anchor in the text of now (null when it cannot be resolved). */
  resolve(anchor) {
    if (!anchor) return null;
    const p = Y.createAbsolutePositionFromRelativePosition(anchor, this.doc);
    return p ? p.index : null;
  }

  /* ---------------- history ---------------- */

  canUndo() { return this.history.undoStack.length > 0; }
  canRedo() { return this.history.redoStack.length > 0; }
  clearHistory() { this.history.clear(true, true); this._pendingMeta = null; this._popped = null; this._undone = new WeakMap(); }

  /** The steps that leave the history: the text they deleted is not kept any
      more.  The steps that stay decide what may be collected. */
  _forgetSteps(ofUndo, ofRedo) {
    if (!ofUndo.length && !ofRedo.length) return;
    const staying = [];
    for (const si of this.history.undoStack) if (ofUndo.indexOf(si) < 0) staying.push(si);
    for (const si of this.history.redoStack) if (ofRedo.indexOf(si) < 0) staying.push(si);
    const live = liveRanges(staying);
    for (const si of ofUndo) {
      this._histBytes -= this._stepBytes.get(si) || 0;
      this._histDropped++;
      dropStep(this.doc, si, live);
    }
    for (const si of ofRedo) {
      this._histBytes -= this._stepBytes.get(si) || 0;
      dropStep(this.doc, si, live);
    }
  }

  /** A step that Yjs itself dropped (it was undone or redone): the text it
      deleted is not kept any more. */
  _forgetPopped(si) {
    const live = liveRanges(this.history.undoStack.concat(this.history.redoStack));
    this._histBytes -= this._stepBytes.get(si) || 0;
    dropStep(this.doc, si, live);
  }

  /** The history is bounded: the oldest steps leave it when there are too many
      of them or when the text they keep alive is too large.  The newest step
      always stays: the last action of the user can be undone. */
  _trimHistory() {
    const u = this.history.undoStack, r = this.history.redoStack;
    if (u.length <= this.historySteps && r.length <= this.historySteps && this._histBytes <= this.historyBytes) return;
    let bytes = this._histBytes, i = 0;
    while (u.length - i > 1 && (u.length - i > this.historySteps || bytes > this.historyBytes)) {
      bytes -= this._stepBytes.get(u[i]) || 0;
      i++;
    }
    const j = Math.max(0, r.length - this.historySteps);
    if (!i && !j) return;
    this.history.stopCapturing();
    this._forgetSteps(u.slice(0, i), r.slice(0, j));
    u.splice(0, i);
    if (j) r.splice(0, j);
  }
  stopCapturing() { this.history.stopCapturing(); }

  /** The mark of the history: the steps the model makes after it belong to the action
      that takes the mark (a tool writes the model and may refuse its own result). */
  mark() { this.stopCapturing(); return { depth: this.history.undoStack.length + this._histDropped }; }

  /** The model goes back to the mark: the steps that were added after it are undone
      and dropped (a tool refuses its own result).  The text is not built to compare it -
      the steps of the history hold it. */
  goBackTo(mark) {
    const depth = Math.max(0, (mark && mark.depth != null ? mark.depth : this.history.undoStack.length + this._histDropped) - this._histDropped);
    while (this.history.undoStack.length > depth && this.canUndo()) this.undoStep();
    this.history.clear(false, true);
    this._pendingMeta = null;
    this._popped = null;
    return this;
  }

  /** The record of the view before a change (the place of the caret in the
      text, the folded headings, the mode): it is kept with the step. */
  beginChange(meta) {
    if (!meta) { this._pendingMeta = null; return; }
    /* The anchor of the caret is taken NOW - on the text BEFORE the change: an
       anchor taken after the change points into the items the change has just
       made, and the undo of the change deletes them, so the caret of the step
       would resolve to the end of the text the step has written. */
    const rec = Object.assign({}, meta);
    if (rec.caret != null) rec.caret = this.anchor(rec.caret);
    this._pendingMeta = rec;
  }

  /** One step back.  Returns { meta } of the step (null when there is none). */
  undoStep() {
    if (!this.history.undoStack.length) return null;
    this._popped = null;
    this._step = 'undo';
    let item = null;
    try { item = this.history.undo(); } finally { this._step = null; }
    if (!item) return null;
    const rec = this._popped;
    /* Yjs puts a NEW item on the other stack (the insertions and the deletions
       of the step are swapped), so the record of the view does not travel with
       the step by itself: the model keeps it for the item of the redo stack. */
    if (rec) { const top = this.history.redoStack[this.history.redoStack.length - 1]; if (top) this._undone.set(top, rec); }
    return { meta: rec };
  }
  /** One step forward. */
  redoStep() {
    if (!this.history.redoStack.length) return null;
    const top = this.history.redoStack[this.history.redoStack.length - 1];
    const rec = this._undone.get(top) || null;
    this._popped = null;
    this._step = 'redo';
    let item = null;
    try { item = this.history.redo(); } finally { this._step = null; }
    if (!item) return null;
    this._undone.delete(top);
    /* the step is on the undo stack again: its record goes with the new item,
       so that the next undo brings the caret back as well */
    if (rec) { const back = this.history.undoStack[this.history.undoStack.length - 1]; if (back) back.meta.set('view', rec); }
    return { meta: rec };
  }

  /* ---------------- events ---------------- */

  /** Subscribes to the changes of the text; returns the unsubscribe function.
      The edits are the ranges of the text BEFORE the change. */
  onChange(cb) {
    this._listeners.add(cb);
    return () => this._listeners.delete(cb);
  }

  _onDelta(event, tr) {
    const delta = event.changes.delta;
    this._indexDelta(delta);
    const edits = [];
    let pos = 0;
    for (const op of delta) {
      if (op.retain != null) { pos += op.retain; continue; }
      if (typeof op.insert === 'string') { edits.push({ start: pos, end: pos, text: op.insert }); continue; }
      if (op.delete != null) { edits.push({ start: pos, end: pos + op.delete, text: '' }); pos += op.delete; continue; }
    }
    this.version++;
    const ev = {
      edits: sortEdits(edits), origin: tr.origin, version: this.version,
      remote: tr.origin === ORIGIN_REMOTE, undo: this._step === 'undo', redo: this._step === 'redo'
    };
    for (const cb of this._listeners) cb(ev);
  }

  /* ---------------- the index follows the delta ---------------- */

  /** The index follows the delta of the text.  A delta is ONE change: its
      operations stand in the order of the walk over the old text (a retain, a
      deletion and an insertion at the same place are the replacement of a
      range), so the change is one region - from the first place it touches to
      the last one.  The lines of that region are read from the text of now and
      spliced into the index; the operations are NOT applied one by one, because
      the text they would be read from already holds all of them (the rules of
      the editor replace the text of a block - a deletion and an insertion). */
  _indexDelta(delta) {
    let oldPos = 0, newPos = 0;
    let from = -1, to = 0, newTo = 0;
    for (const op of delta) {
      if (op.retain != null) { oldPos += op.retain; newPos += op.retain; continue; }
      if (typeof op.insert === 'string') {
        if (from < 0) from = oldPos;
        newPos += op.insert.length;
        to = oldPos; newTo = newPos;
        continue;
      }
      if (op.delete != null) {
        if (from < 0) from = oldPos;
        oldPos += op.delete;
        to = oldPos; newTo = newPos;
        continue;
      }
    }
    if (from < 0) return;                       /* the text did not change */
    /* The lines of the region: the line of the first place and the line of the
       last one (an end at the start of a line belongs to the line that starts
       there - the terminator of the line above it is gone and the two lines are
       one line now).  Nothing before the region changed: the place of its start
       is its place in the text of now; the tail behind the change keeps its
       length and moves by the difference of the two ends. */
    const i = this.index.lineOf(from);
    const j = this.index.lineOf(to);
    const start = this.index.lineStart(i);
    const end = this.index.lineEnd(j) + (newTo - to);
    const text = this.read(start, Math.max(start, end));
    const lens = lensOf(text);
    /* the region ends with a line break and the document goes on: the empty
       piece behind it is the line that follows, not a line of the region */
    if (text.endsWith('\n') && lens.length > 1 && j + 1 < this.index.lineCount()) lens.pop();
    this.index.splice(i, j, lens);
  }

  /* ---------------- checks ---------------- */

  /** The index against the text (the stands call it after every operation). */
  verify() {
    const text = this.text();
    const want = lensOf(text);
    const got = this.index.lens();
    let ok = want.length === got.length && this.index.length() === text.length;
    for (let i = 0; ok && i < want.length; i++) if (want[i] !== got[i]) ok = false;
    return { ok, lines: got.length, wantLines: want.length, length: this.index.length(), textLength: text.length };
  }

  destroy() { this.history.destroy(); this.doc.destroy(); }
}

/** Escapes a text for a regular expression (the query of a search). */
function escapeRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

/**
 * The places of a query in the text of a Y.Text: ONE pass over the items of the
 * text, the whole string is never built (the buffer holds a piece of the text
 * and the tail a match can still start in).  Returns [[start, end], ...] in the
 * order of the text; the matches do not overlap; the pass stops at `limit`
 * matches.  The offsets are the offsets of the text (UTF-16, as in Yjs).
 */
function findInText(ytext, query, opts = {}) {
  const q = String(query == null ? '' : query);
  if (!q) return [];
  const limit = opts.limit > 0 ? opts.limit : 5000;
  const re = new RegExp(escapeRe(q), opts.matchCase ? 'g' : 'gi');
  const keep = q.length - 1;
  const out = [];
  let buf = '', base = 0;
  let n = ytext._start;
  while (n !== null) {
    if (!n.deleted && n.countable) {
      const c = n.content;
      if (c.constructor === Y.ContentString) {
        buf += c.str;
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(buf)) !== null) {
          const start = base + m.index;
          if (out.length && start < out[out.length - 1][1]) continue;
          out.push([start, start + m[0].length]);
          if (out.length >= limit) return out;
        }
        if (buf.length > keep) { base += buf.length - keep; buf = buf.slice(buf.length - keep); }
      }
    }
    n = n.right;
  }
  return out;
}

/** Creates a model. */
function createModel(opts) { return new Model(opts); }

module.exports = {
  Model, LineIndex, createModel, lensOf, sortEdits, findInText, escapeRe,
  ORIGIN_LOCAL, ORIGIN_UNTRACKED, ORIGIN_REMOTE, ROLE_EDITOR, ROLE_VIEWER
};
