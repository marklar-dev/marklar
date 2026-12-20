/* Marklar Core - document.js
   Dependencies: cst, semantic, edittime, parser, diagnostics, values, text, export
   Generated from the mono core bundle by tools/extract_core.py. */
/**
 * Marklar Core — Document API.
 *
 * The single entry point for UI, CLI and tests (spec "Document API"):
 *
 *   const doc = createDocument(markdown, { resolveFile, seed });
 *   doc.getText() / doc.setText(text) / doc.applyEdit({start, end, text})
 *   doc.transaction(() => { ...several edits... })        // one undo step
 *   doc.undo() / doc.redo()
 *   doc.getCST()  doc.getAST()  doc.evaluate()
 *   doc.getDiagnostics()  doc.getNodes()  doc.findNode(id)
 *   doc.getValue('Character.Health', { node: 'Tavern' })
 *   doc.evalExpression('NPC.Skeleton.Health * 2')
 *   doc.getTables()  doc.getTable('NPC')
 *   doc.on('change', fn)
 *   doc.snapshot()   // serializable summary used by the editor and the worker
 *
 * Markdown text is the only source of truth: every derived structure (CST,
 * semantic AST, evaluation) is rebuilt lazily from it and cached until the
 * next change. Parsed expressions are cached across rebuilds, so a full
 * recalculation on every keystroke stays cheap.
 */
const { parseCST, printCST, rebuildCST, firstLineOf } = require('./cst.js');
const { DocumentIndex } = require('./elementindex.js');
const { buildSemantic } = require('./semantic.js');
const { EditTimeInterpreter } = require('./edittime.js');
const { parseExpression } = require('./parser.js');
const { DiagnosticBag } = require('./diagnostics.js');
const { LSError, format, typeOf } = require('./values.js');
const { nodeKey, splitLines } = require('./text.js');
const { buildGraph, updateGraph } = require('./graph.js');
const { createModel } = require('./model.js');
const { exportScenario, exportTables, exportFiles } = require('./export.js');

/** The hidden property of a block that keeps the facts the lists of the
    document are made of (the anchors, the headings, the footnotes). */
const FACTS = '__mkFacts';
/** The hidden property of an entry of a list: the block it was made from (the
    list is put together again from the entries of the blocks that are still
    there, so every entry knows its block). */
const ENTRY_BLOCK = '__mkEntryBlock';
function entryOf(b, o) { Object.defineProperty(o, ENTRY_BLOCK, { value: b, enumerable: false, configurable: true }); return o; }

const MAX_EXPR_CACHE = 5000;
const MAX_LINE_CACHE = 8000;
const MIN_LINE_CACHE = 1024;

/* A cache of the derived data of the lines (the tokens of a line, the data of
   a line, a parsed expression).  The entries that were not read since the last
   sweep are dropped, so the memory of the caches follows the WINDOW - the lines
   the consumer draws - and not the length of the document. */
class LineCache extends Map {
  constructor(limit) { super(); this.limit = limit; }
  /* an entry is [the value, was it read since the last sweep]: a read marks the
     entry itself, the keys of the entries are not collected a second time */
  get(k) { const e = super.get(k); if (e === undefined) return undefined; e.used = true; return e.v; }
  set(k, v) {
    const e = super.get(k);
    if (e !== undefined) { e.v = v; e.used = true; } else super.set(k, { v: v, used: true });
    return this;
  }
  /** Drops the entries that were not read since the last sweep (the oldest go
      first when everything was read). */
  sweep(limit) {
    if (limit > 0) this.limit = limit;
    if (this.size > this.limit) {
      for (const [k, e] of this) {
        if (this.size <= this.limit) break;
        if (!e.used) super.delete(k);
      }
      for (const k of this.keys()) {
        if (this.size <= this.limit) break;
        super.delete(k);
      }
    }
    for (const e of this.values()) e.used = false;
  }
}

/* The ranges of the text a consumer draws (the window): [[from, to], ...].
   null - the whole document. */
function normRanges(ranges) {
  if (!Array.isArray(ranges) || !ranges.length) return null;
  const out = [];
  for (const r of ranges) {
    if (!r || r.length < 2) continue;
    const a = Math.max(0, Math.min(r[0], r[1]));
    const b = Math.max(r[0], r[1]);
    if (!(b >= 0) || !(a >= 0)) continue;
    out.push([a, b]);
  }
  if (!out.length) return null;
  out.sort((x, y) => x[0] - y[0]);
  return out;
}
/* Does the element of the document stand in the window?  An element without a
   place (no offset and no line) is always sent: it cannot be located, and it
   does not grow with the text. */
function winFilter(ranges, lines) {
  return (x) => {
    let s = x.start != null ? x.start : null;
    if (s == null && x.line != null && lines[x.line]) s = lines[x.line].start;
    if (s == null) return true;
    const e = (x.end != null && x.end >= s) ? x.end : s;
    for (const [a, b] of ranges) {
      if (s > b) continue;
      if (e < a) break;
      return true;
    }
    return false;
  };
}

class MarklarDocument {
  /**
   * @param {string} text Markdown source
   * @param {object} [opts]
   * @param {(path:string)=>string|null} [opts.resolveFile] returns the text of a project file (imports)
   * @param {number} [opts.seed=1] random seed of edit-time random()/chance()
   */
  constructor(text = '', opts = {}) {
    this.opts = opts;
    /* the model: one Y.Doc with one Y.Text - the only owner of the text */
    this._m = opts.model || createModel({ text: String(text), role: opts.role });
    this.version = 0;
    this._cst = null;              // the tree of the blocks of the last build
    this._pendingEdit = null;      // the one change since that build (the tree is rebuilt from it)
    this._fullReplace = false;     // the whole text was replaced: the computation starts again
    this._listeners = new Map();
    this._off = this._m.onChange(ev => this._onModelChange(ev));
    this._exprCache = new LineCache(MAX_EXPR_CACHE);
    this._session = null;          // the state of the interpreter between the runs
    this._changedLines = null;     // the lines that the last change has touched
    this._lineCache = new LineCache(MAX_LINE_CACHE);   // the data of the lines that were read
    this._tokCache = new LineCache(MAX_LINE_CACHE);    // the tokens of the lines that were read
    this._prev = null;             // the values of the last snapshot (what has changed)
    this._cstInc = 0;              // the tree of the blocks was rebuilt after a change
    this._cstFull = 0;             // the tree of the blocks was built from scratch
    this._invalidated = null;      // the elements that depend on the last change
    /* the lists of the document: {list, places, tree} - the entries, the place
       every block stood at when its entries were put in the list, and the tree
       of the blocks the list was made from (the list is put together again on
       a change) */
    this._headings = null;
    this._headingsDeep = null;     // every heading of the text (a heading inside a quote or a list too)
    this._graph = null;            // the state of the graph of the last build (its tree, heads, articles)
    this._headingsSent = null;     // the list the last snapshot carried
    this._deepSent = null;         // the deep list of the headings the last snapshot carried
    this._fnSent = null;           // the footnotes the last snapshot carried
    this._refsSent = null;         // the definitions of the reference links the last snapshot carried
    this._anchors = null;
    this._anchorsSent = null;      // the list the last snapshot carried
    this._footnotes = null;
    /* the facts of a block (the anchors, the headings, the footnotes) are kept
       on the block itself (a hidden property: the tree stays the tree of the
       parse) */
    this._c = {};                  // the derived structures of the current text
    this._ast = null;              // the semantic tree of the last build
    this._astTree = null;          // the tree of the blocks it was built from
    this._idx = null;              // the index of the elements (it follows the semantic tree)
  }

  /* ---------------- text & edits ---------------- */

  /** The whole text (the export, the parse): the model materializes it. */
  getText() { return this._m.text(); }

  /** The model of the text (Yjs). */
  get model() { return this._m; }

  /** Replaces the whole text by one write of the model. */
  setText(text, { history = true } = {}) {
    text = String(text);
    /* the model is compared by ranges: the whole text is not built to see that
       it is the text of now */
    if (this._m.holds(text)) return this;
    this._fullReplace = true;
    this._m.replaceAll(text, { track: history });
    this._fullReplace = false;
    return this;
  }

  /**
   * Applies one edit or a list of edits {start, end, text} (offsets in the
   * current text; a list is applied from the end so offsets stay valid).
   */
  applyEdit(edits, opts = {}) {
    const list = (Array.isArray(edits) ? edits : [edits]).slice()
      .sort((a, b) => (b.start - a.start) || ((b.end - b.start) - (a.end - a.start)));
    const len = this._m.length;
    for (const e of list) {
      if (e.start < 0 || e.end < e.start || e.end > len) throw new RangeError(`Invalid edit range ${e.start}..${e.end}`);
    }
    // The elements that depend on the change: the index knows them exactly
    // (the readers of what the changed lines write and the units of the
    // subtree of the scope).  They are counted before the text changes.
    // The editor's main-thread document does not need this (the worker computes
    // the values): opts.invalidate === false skips the full evaluate, so a
    // keystroke only rebuilds the changed block of the CST.
    if (opts.invalidate !== false) {
      const idx = this._index();
      if (idx) {
        const lines = this.getCST().lines;
        let from = Infinity, to = -1;
        for (const e of list) {
          const a = lineAt(lines, e.start), b = lineAt(lines, e.end);
          if (a < from) from = a;
          if (b > to) to = b;
        }
        if (from !== Infinity) this._invalidated = idx.invalidate(from, to);
      }
    }
    // the change goes to the model: it tells the tree of the blocks and the
    // listeners (the derived structures are rebuilt when they are asked for)
    this._m.applyEdit(list, { track: opts.history !== false });
    return this;
  }

  /** The index of the elements of the document (it needs the computation). */
  _index() {
    if (!this._c.index) { try { this.evaluate(); } catch (e) { /* the index is built with the computation */ } }
    return this._c.index || null;
  }

  /** The elements that depend on the last change (the units to recalculate). */
  getInvalidated() {
    return this._invalidated ? { ids: this._invalidated.ids, count: this._invalidated.ids.size } : null;
  }

  /** Groups several edits into one undo step and one change event. */
  transaction(fn) { return this._m.transact(() => fn(this)); }

  /** One step back: the history of the model (Yjs). */
  undo() { return this._m.undoStep() !== null; }
  /** One step forward. */
  redo() { return this._m.redoStep() !== null; }
  canUndo() { return this._m.canUndo(); }
  canRedo() { return this._m.canRedo(); }

  /** Subscribes to 'change'; returns an unsubscribe function. */
  on(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
    return () => this._listeners.get(type).delete(fn);
  }

  /* ---------------- derived structures ---------------- */

  /** Lossless syntax tree (printCST(getCST()) === getText()). */
  getCST() {
    if (!this._c.cst) {
      if (this._tokCache.size > MAX_LINE_CACHE) this._tokCache.sweep();
      /* the tree of the blocks survives a change: only the changed block is
         parsed again (the blocks that did not change are the same objects) */
      if (this._cst && this._pendingEdit) {
        const next = rebuildCST(this._cst, this._pendingEdit, this._m, this._tokCache);
        if (next) {
          this._c.cst = next; this._cstInc++;
          /* the tokens of these blocks were rewritten by the resolution of the
             reference links: the facts they were made of are gone */
          for (const b of next.refRewritten || []) delete b[FACTS];
        } else this._cstFull++;
      }
      if (!this._c.cst) {
        this._c.cst = parseCST(this._m.text(), { cache: this._tokCache });
        this._cstFull++;
        this._changedLines = null;         // the whole tree is new: nothing to keep
      }
      this._cst = this._c.cst;
      this._pendingEdit = null;
    }
    return this._c.cst;
  }

  /** Semantic AST: nodes, units, tables. */
  getAST() {
    if (!this._c.ast) {
      if (this._exprCache.size > MAX_EXPR_CACHE) this._exprCache.sweep();
      if (this._lineCache.size > MAX_LINE_CACHE) this._lineCache.sweep();
      const tree = this.getCST();
      /* The tree of the previous build: the blocks that have not changed are the
         same objects (the tree survives the change) and the trees say which
         blocks were parsed again, which left and which had their tokens
         rewritten.  It is used when it was built from this tree or from a tree
         this one was rebuilt from. */
      let prev = null, prevTree = null;
      if (this._ast) for (let t = tree; t; t = t.base) { if (t === this._astTree) { prev = this._ast; prevTree = t; break; } }
      /* the length of the text, not the text: the build reads the lines from
         the tree of the blocks, the whole text is never materialized here */
      this._c.ast = buildSemantic(tree, this._m.length, { exprCache: this._exprCache, lineCache: this._lineCache, prev, prevTree });
      this._ast = this._c.ast;
      this._astTree = tree;
    }
    return this._c.ast;
  }

  /** Runs the edit-time interpreter (cached until the next change). */
  evaluate() {
    if (!this._c.result) {
      const t0 = now();
      const ast = this.getAST();
      // The interpreter keeps its state between the runs and works on the
      // change of the semantic tree (the units that left, the units that came,
      // the names that were counted again); a tree it does not stand at is a
      // full run.
      const interp = new EditTimeInterpreter(ast, {
        seed: this.opts.seed ?? 1, importer: this._importer(),
        session: this._session
      });
      this._c.interp = interp;
      this._c.result = interp.run();
      this._session = interp.session;
      // the index of the elements of the document and their links: the units
      // by their lines, the graph of the dependencies and the tree of the
      // scopes.  A change of the text is counted against it.
      if (this._idx) this._idx.update(ast, this._c.result.graph);
      else this._idx = new DocumentIndex(ast, this._c.result.graph);
      this._c.index = this._idx;
      this._c.ms = now() - t0;
    }
    return this._c.result;
  }

  /** All diagnostics (syntax + evaluation), sorted, with line / column.
   *  @param {{ranges?: number[][]}} [opts] only the diagnostics of these ranges
   *  of the text (the window); without it - the whole document (kept until the
   *  next change). */
  getDiagnostics(opts = {}) {
    const ranges = normRanges(opts.ranges);
    if (!ranges) {
      if (this._c.diags) return this._c.diags;
      return (this._c.diags = this._diagnostics(null).items);
    }
    return this._diagnostics(ranges).items;
  }
  /* The diagnostics of the document: the counters are ALWAYS the counters of
     the whole document, the items are mapped for the window only (the text of
     the line of a diagnostic is not built for the diagnostics outside it). */
  _diagnostics(ranges) {
    const lines = this.getCST().lines;
    const inWin = ranges ? winFilter(ranges, lines) : null;
    /* the window first: a diagnostic outside it is counted (the counters are
       the counters of the whole document) but it is not materialized */
    let errors = 0, warnings = 0;
    const picked = [];
    const seen = new Set();
    const take = d => {
      if (d.severity === 'error') errors++;
      else if (d.severity === 'warning') warnings++;
      if (inWin && !inWin(d)) return;
      const key = d.code + '|' + d.message + '|' + d.start + '|' + d.line;
      if (seen.has(key)) return;
      seen.add(key);
      picked.push(d);
    };
    for (const d of this.getAST().diagnostics.items) take(d);
    for (const d of this.evaluate().diagnostics.items) take(d);
    const rank = { error: 0, warning: 1, info: 2 };
    picked.sort((a, b) => (a.line ?? 1e9) - (b.line ?? 1e9) || rank[a.severity] - rank[b.severity] || (a.start ?? 0) - (b.start ?? 0));
    const items = picked.map(d => {
      let line = d.line;
      if (line == null && d.start != null) line = lineAt(lines, d.start);
      const L = line != null ? lines[line] : null;
      return { ...d, line, column: L && d.start != null ? Math.max(0, d.start - L.start) : null, source: L ? L.text : '' };
    });
    return { items, errors, warnings };
  }

  /* ---------------- the lists of the document: facts of the blocks ---------------- */

  /** The facts of a block the lists of the document are made of: the anchors of
   *  the block, its headings (the top level and every depth), the definitions
   *  and the references of its footnotes.  They belong to the BLOCK: a block
   *  that a change has not touched is the same object in the new tree (its
   *  places move, its content does not), so the facts of a block are computed
   *  once and kept with it, and a list is put together from the facts of the
   *  blocks - the entries of a block that has moved are shifted by the move of
   *  their block (every entry knows its block, the list remembers the place the
   *  block stood at when its entries were put in). */
  _factsOf(b, cst) {
    /* the facts are made of the tokens of the block: they stay with it while
       the block is the same object (its places may move); a block that was
       parsed again or whose tokens the resolution of the reference links has
       rewritten has no facts */
    const have = b[FACTS];
    if (have) return have;
    const f = { anchors: [], headings: [], deep: null, defs: [], fnRefs: [] };
    /* the text of the line of a place: the tree of the lines carries it, the
       text of the model is not read for the list */
    const lineTextOf = line => { const L = cst.lines && cst.lines[line.line]; return L ? L.text : ''; };

    /* --- the anchors --- */
    /* an HTML anchor of the text (<a id="X"> / <a name="X">): the view draws it
       as its source text, the place of the anchor is the place of its tag */
    const HTML_ANCHOR = /<a\s+(?:id|name)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
    /* the destination of a link and the text of a code span are never anchors */
    const IN_LINK = /^(?:link|refLink|image|refImage|url|footnoteRef)$/;
    /* the places of the tokens of a line are relative to the line: the place in
       the document is the start of the line plus the place in it */
    const walkA = (node, line, inLink) => {
      if (node.type === 'line') line = node;
      if (node.type === 'inline' && IN_LINK.test(node.kind || '')) inLink = true;
      if (node.type === 'token') {
        if (!line) return;
        if (node.kind === 'anchor') {
          const m = /^\^([\p{L}][\p{L}\p{N}_-]*)/u.exec(node.text || '');
          if (!m) return;
          const start = line.start + node.start;
          f.anchors.push(entryOf(b, { id: m[1], kind: 'caret', start: start, end: start + (node.end - node.start), line: line.line, text: lineTextOf(line) }));
          return;
        }
        if (node.kind === 'text' && !inLink) {
          const t = node.text || '';
          HTML_ANCHOR.lastIndex = 0;
          let m;
          while ((m = HTML_ANCHOR.exec(t))) {
            const id = m[1] != null ? m[1] : (m[2] != null ? m[2] : m[3]);
            if (!id) continue;
            const start = line.start + node.start + m.index;
            f.anchors.push(entryOf(b, { id: id, kind: 'html', start: start, end: start + m[0].length, line: line.line, text: lineTextOf(line) }));
          }
        }
        return;
      }
      for (const c of (node.children || [])) walkA(c, line, inLink);
    };
    walkA(b, null, false);

    /* --- the footnotes --- */
    const walkF = (node, line) => {
      if (node.type === 'line') line = node;
      if (node.type === 'footnoteDef') {
        f.defs.push(entryOf(b, { label: node.label || '', start: node.start, end: node.end, line: lineAt(cst.lines, node.start) }));
      } else if (node.type === 'inline' && node.kind === 'footnoteRef' && line) {
        const start = line.start + node.start;
        f.fnRefs.push(entryOf(b, { label: node.label || '', start: start, end: start + (node.end - node.start), line: line.line }));
        return;
      }
      for (const c of (node.children || [])) walkF(c, line);
    };
    walkF(b, null);

    /* --- the headings --- */
    const take = h => {
      const first = h.children && h.children[0];
      const line = first && first.line != null ? first.line : lineAt(cst.lines, h.start);
      return entryOf(b, { level: h.level || 1, line: line, start: h.start, end: h.end, text: this._m.read(h.start, h.end).replace(/\n+$/, '') });
    };
    if (b.type === 'heading') f.headings.push(take(b));
    Object.defineProperty(b, FACTS, { value: f, enumerable: false, writable: true, configurable: true });
    return f;
  }

  /** The headings of a block at every depth: a quote is a document of its own
   *  and is parsed with the definitions of the reference links of the document,
   *  so these facts are kept with the map of the definitions they were made
   *  with (the anchors, the footnotes and the headings of the top level do not
   *  depend on it). */
  _deepOf(b, cst) {
    const f = this._factsOf(b, cst);
    if (f.deep) return f.deep;
    f.deep = [];
    /* a heading of the top level is the whole deep list of its block: its
       facts are known already, the text of the title is not read again */
    /* the entries of the deep list are its own: a list moves its entries by
       the move of their block, and the two lists do not share an entry */
    if (b.type === 'heading') {
      f.deep = f.headings.map(h => entryOf(b, { level: h.level, line: h.line, start: h.start, end: h.end, text: h.text }));
      return f.deep;
    }
    const take = h => {
      const first = h.children && h.children[0];
      const line = first && first.line != null ? first.line : lineAt(cst.lines, h.start);
      return entryOf(b, { level: h.level || 1, line: line, start: h.start, end: h.end, text: this._m.read(h.start, h.end).replace(/\n+$/, '') });
    };
    /* every heading of the text: a heading inside a quote or a list is a target
       of a link too (the contents keeps the list of the top level).  A quote is
       a document of its own - the view parses the text of a quote the way the
       core parses a document, so a heading inside a quote ("> ## Name") is a
       heading of the text although the CST of the document keeps the lines of
       the quote as lines.  The quote is parsed the same way here and the places
       of its headings are counted back to the model through its lines. */
    const takeIn = (h, lines, descs, text) => {
      const first = h.children && h.children[0];
      const li = first && first.line != null ? first.line : lineAt(lines, h.start);
      const d = descs[li], L = lines[li];
      if (!d || !L) return;
      const shift = d.start - L.start;
      const start = Math.max(d.start, Math.min(h.start + shift, d.end));
      const end = Math.max(start, Math.min(h.end + shift, d.end));
      f.deep.push(entryOf(b, { level: h.level || 1, line: lineAt(cst.lines, start), start: start, end: end, text: text.slice(h.start, h.end).replace(/\n+$/, '') }));
    };
    const quoteHeadings = (q, lines, descs) => {
      const buf = [], next = [];
      for (const ln of (q.children || [])) {
        const L = lines[ln.line];
        if (!L) { buf.push(''); next.push(null); continue; }
        const t = L.text || '';
        const m = /^ {0,3}> ?/.exec(t);
        const cut = m ? m[0].length : 0;
        const d = descs ? descs[ln.line] : null;
        const base = d ? d.start : L.start, end = d ? d.end : L.end;
        buf.push(t.slice(cut));
        next.push({ start: Math.min(base + cut, end), end: end });
      }
      const text = buf.join('\n');
      let inner = null;
      try { inner = parseCST(text, { refs: cst.refs || null }); } catch (e) { inner = null; }
      if (!inner) return;
      const walkIn = n => {
        if (n.type === 'heading') { takeIn(n, inner.lines, next, text); return; }
        if (n.type === 'blockquote') { quoteHeadings(n, inner.lines, next); return; }
        for (const c of (n.children || [])) walkIn(c);
      };
      for (const c of (inner.children || [])) walkIn(c);
    };
    const walkH = (n, lines, descs, text) => {
      if (n.type === 'heading') { if (descs) takeIn(n, lines, descs, text); else f.deep.push(take(n)); return; }
      if (n.type === 'blockquote') { quoteHeadings(n, lines, descs); return; }
      for (const c of (n.children || [])) walkH(c, lines, descs, text);
    };
    walkH(b, cst.lines, null, null);
    return f.deep;
  }
  /** The blocks that left the tree and the blocks whose tokens were rewritten
   *  since the tree a list was put together from, and the blocks that came. */
  _listChange(tree, from) {
    const gone = new Set(), rewritten = new Set(), came = new Set();
    for (let t = tree; t && t !== from; t = t.base) {
      for (const b of (t.dropped || [])) gone.add(b);
      for (const b of (t.refRewritten || [])) rewritten.add(b);
      const rb = t.rebuilt;
      if (rb) for (let i = rb.from; i <= rb.to; i++) came.add(t.children[i]);
    }
    return { gone, rewritten, came };
  }

  /** Puts a list of the facts of the blocks together again after a change: the
   *  entries of the blocks that are still the same objects are kept and move
   *  with their block, the entries of the blocks that left the tree or whose
   *  tokens were rewritten are dropped, the entries of the blocks that came are
   *  put in their place.  The whole list is put together only when there is no
   *  list of a tree before (the first build, the whole text replaced).
   *
   *  @param {{list: object[], places: Map, tree: object}|null} state the list
   *        as it was put together: its entries, the place every block stood at
   *        when its entries were put in the list, and the tree it was made from
   *  @param {object} tree the tree of the blocks of the text of now
   *  @param {(b: object, tree: object) => object[]} pick the entries of a block
   */
  _relist(state, tree, pick) {
    const all = () => {
      const list = [], places = new Map();
      for (const b of tree.children || []) {
        const es = pick(b, tree);
        if (!es.length) continue;
        for (const e of es) list.push(e);
        places.set(b, { start: b.start, firstLine: firstLineOf(b) || 0 });
      }
      return { list, places, tree };
    };
    if (!state || !state.tree) return all();
    let linked = false;
    for (let t = tree; t; t = t.base) { if (t === state.tree) { linked = true; break; } }
    if (!linked) return all();
    const { gone, rewritten, came } = this._listChange(tree, state.tree);
    const places = state.places;
    const list = [];
    let lastB = null, off = 0, dl = 0;
    for (const e of state.list) {
      const b = e[ENTRY_BLOCK];
      if (gone.has(b) || rewritten.has(b)) continue;
      if (b !== lastB) {
        /* the entries of a block stand together: the move of the block since
           its entries were put in the list is counted once */
        lastB = b;
        const rec = places.get(b);
        const fl = firstLineOf(b) || 0;
        off = b.start - rec.start; dl = fl - rec.firstLine;
        if (off || dl) { rec.start = b.start; rec.firstLine = fl; }
      }
      if (off || dl) { e.start += off; e.end += off; e.line += dl; }
      list.push(e);
    }
    const put = new Set();
    const add = b => {
      if (put.has(b) || gone.has(b)) return;
      put.add(b);
      const es = pick(b, tree);
      if (!es.length) { places.delete(b); return; }
      places.set(b, { start: b.start, firstLine: firstLineOf(b) || 0 });
      for (const e of es) {
        const s = e.start;
        let lo = 0, hi = list.length;
        while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid].start <= s) lo = mid + 1; else hi = mid; }
        list.splice(lo, 0, e);
      }
    };
    for (const b of came) add(b);
    for (const b of rewritten) add(b);
    for (const b of gone) places.delete(b);
    return { list, places, tree };
  }

  /** The headings of the document in the order of the text: the level, the line, the
   *  place and the raw text of the title.  The structure of the document is the
   *  core's (a line inside a fence or a comment is not a heading); the name a
   *  list shows is the consumer's business.  The list is kept until the next
   *  change of the text. */
  getHeadings(deep) {
    const cst = this.getCST();
    const state = deep ? this._headingsDeep : this._headings;
    if (state && state.tree === cst) return state.list;
    const next = this._relist(state, cst, deep ? (b, t) => this._deepOf(b, t) : (b, t) => this._factsOf(b, t).headings);
    if (deep) this._headingsDeep = next; else this._headings = next;
    return next.list;
  }

  /** The anchors of the document in the order of the text: the identifier
   *  (without the "^"), its place and its line.  What an anchor is decides the
   *  core (the end of a line of a block, never the text of a code or of a
   *  link); the list is kept until the next change of the text.  A jump to an
   *  anchor that the window does not draw asks for this list: the place of the
   *  anchor is drawn and the anchor is looked for in the view. */
  getAnchors() {
    const cst = this.getCST();
    if (this._anchors && this._anchors.tree === cst) return this._anchors.list;
    this._anchors = this._relist(this._anchors, cst, (b, t) => this._factsOf(b, t).anchors);
    return this._anchors.list;
  }

  /** The footnotes of the document in the order of the text: the definitions
   *  ("[^label]: text") and the references ("[^label]") with their places.
   *  What a footnote is decides the core (the CST); a jump to a footnote that
   *  the window does not draw asks for this list: the place of the footnote is
   *  drawn and the footnote is looked for in the view.  The list is kept until
   *  the next change of the text. */
  getFootnotes() {
    const cst = this.getCST();
    const have = this._footnotes;
    if (have && have.defs.tree === cst) return have.out;
    const defs = this._relist(have ? have.defs : null, cst, (b, t) => this._factsOf(b, t).defs);
    const refs = this._relist(have ? have.refs : null, cst, (b, t) => this._factsOf(b, t).fnRefs);
    this._footnotes = { defs, refs, out: { defs: defs.list, refs: refs.list } };
    return this._footnotes.out;
  }

  /** The graph of the document: the articles (a heading and the text under it)
   *  with their places in the text, the comment of the geometry of a node, the
   *  options (the bullets of the text) and the links of the text (the
   *  transitions and the links to the nodes).  The canvas draws its nodes from
   *  it and reads the body of a node it shows from the model by its place: the
   *  text of the whole document is not built for the graph.  The list is kept
   *  until the next change of the text. */
  getGraph() {
    const cst = this.getCST();
    const have = this._graph;
    if (have) {
      if (have.tree === cst) return have.out;
      /* one change of the tree since the graph was made: only the articles
         the change touches are read again */
      if (cst.base === have.tree) {
        const next = updateGraph(this._m, have, cst);
        if (next) { this._graph = next; return next.out; }
      }
    }
    this._graph = buildGraph(this._m, cst);
    return this._graph.out;
  }

  /** Nodes (headings) in document order. */
  getNodes() {
    if (this._c.nodes) return this._c.nodes;
    return (this._c.nodes = this.getAST().nodes.map(n => this._nodeOf(n)));
  }
  /** A node as the consumers see it. */
  _nodeOf(n) {
    return {
      id: n.id, name: n.name, key: n.key, level: n.level, line: n.line,
      entry: n.entry, scenario: n.scenario, parent: n.parent && !n.parent.isRoot ? n.parent.id : null
    };
  }

  /** Finds a node by id; spaces and case are ignored ("Barmen Talk" == "barmentalk"). */
  findNode(id) {
    const hit = this.getAST().byKey.get(nodeKey(id));
    return hit ? hit[0] : null;
  }

  /** Value of a variable / property path as seen from the end of a node (or of the document). */
  getValue(name, opts = {}) {
    const r = this.evalExpression(String(name), opts);
    if (r.error) throw new LSError(r.error);
    return r.value;
  }

  /**
   * Evaluates an expression against the current edit-time state.
   * @returns {{value:*, display:string, type:string, error:string|null}}
   */
  evalExpression(src, { node = null } = {}) {
    this.evaluate();
    const interp = this._c.interp;
    const n = node ? (typeof node === 'string' ? this.findNode(node) : node) : this.getAST().root;
    if (!n) return { value: '', display: '', type: 'null', error: `Node "${node}" not found` };
    try {
      const { ast } = parseExpression(src);
      const quietDiags = interp.diags;
      interp.diags = new DiagnosticBag();             // do not pollute document diagnostics
      try {
        const value = interp.eval(ast, { node: n, pos: Infinity, base: 0 });
        const warn = interp.diags.items[0];
        return { value, display: format(value), type: typeOf(value), error: null, warning: warn ? warn.message : null };
      } finally { interp.diags = quietDiags; }
    } catch (e) {
      return { value: '', display: '', type: 'null', error: e.message };
    }
  }

  /** Table models (after evaluation). */
  getTables() { this.evaluate(); return (this.getAST().__tableUnits || []).map(u => u.model).filter(Boolean); }
  getTable(name) { this.evaluate(); return this._c.result.state.tables.get(String(name).toLowerCase()) || null; }

  /**
   * Serializable summary of the evaluated document. Consumers (the editor,
   * the worker protocol) only need this object.
   */
  /**
   * @param {{ranges?: number[][]}} [opts] the ranges of the text the consumer
   *   draws (the window): the tree, the values and the diagnostics are sent
   *   for them only, so the snapshot does not grow with the document.  The
   *   counters of `stats` are always the counters of the whole document.
   */
  snapshot(opts = {}) {
    const ranges = normRanges(opts.ranges);
    const ast = this.getAST();
    const res = this.evaluate();
    const lines = this.getCST().lines;
    const inWin = ranges ? winFilter(ranges, lines) : null;
    const keep = (x) => !inWin || inWin(x);
    const idx = this._c.index;
    /* The units of the window: the units of the lines the window covers, and
       the units that reach into them from above (a table, a statement that
       goes on).  The snapshot does not walk the units of the document. */
    let win = ast.units;
    if (ranges) {
      win = [];
      const seen = new Set();
      for (const [a, b] of ranges) {
        const l0 = lineAt(lines, a), l1 = lineAt(lines, b);
        for (const u of idx.unitsTouchingLines(l0, l1)) if (!seen.has(u)) { seen.add(u); win.push(u); }
      }
    }
    // diagnostics raised inside %inline% chips are shown on the chips themselves
    const chips = [], inlines = [], tables = [], conds = [];
    for (const u of win) {
      if (!keep(u)) continue;
      if (u.kind === 'inline') {
        chips.push(u);
        const r = res.inlines.get(u.uid) || { value: '', error: null };
        inlines.push({ uid: u.uid, raw: u.raw, expr: u.exprText, isExpr: u.isExpr, line: u.line, start: u.start, end: u.end, container: u.container, inComment: u.inComment, value: format(r.value), type: typeOf(r.value), error: r.error });
      } else if (u.kind === 'table') {
        if (!u.model) continue;
        const t = u.model;
        tables.push({
          uid: u.uid, name: t.name, valid: t.valid, line: u.line, start: u.start, end: u.end,
          rows: t.grid.map(row => row.map(c => ({
            text: c.decl ? c.decl.text : '', formula: c.formula,
            display: c.formula ? (c.state === 'error' ? '#ERROR' : format(c.value)) : (c.decl ? c.decl.text : ''),
            error: c.error
          })))
        });
      } else if (u.kind === 'cond') {
        if (u.form === 'close') continue;
        conds.push({ uid: u.uid, line: u.line, start: u.start, end: u.end, form: u.form, mode: u.mode, value: u.mode === 'edit' ? res.conds.get(u.uid) ?? null : null });
      }
    }
    const inChip = d => d.start != null && chips.some(u => d.start >= u.start && d.start < u.end);
    const dg = this._diagnostics(ranges);
    const diagnostics = dg.items.map(d => ({
      severity: d.severity, code: d.code, message: d.message, line: d.line, column: d.column,
      start: d.start, end: d.end, lineText: d.lineText || '', source: d.source, inline: inChip(d)
    }));
    const nTables = ast.tables.length;
    const nVars = res.varsCount || 0;
    const vars = [];
    const seenVars = new Set();
    const addVar = v => {
      if (!v || v.state === 'builtin' || seenVars.has(v)) return;
      seenVars.add(v);
      const place = { start: v.decl ? v.decl.start : null, end: v.decl ? v.decl.end : null, line: v.line };
      if (!keep(place)) return;
      vars.push({
        ns: v.ns.label, name: v.name, value: format(v.value), type: typeOf(v.value), state: v.state, line: v.line,
        start: place.start, end: place.end, error: v.error
      });
    };
    if (ast.__counts.imports) {
      // the variables of an import do not belong to a statement of this document
      for (const v of res.state.allVariables()) addVar(v);
    } else {
      for (const u of win) if (u.kind === 'assign') addVar(u.var);
    }
    // The order of the variables is the order of their declaration (the order
    // of the lines), so that it does not depend on what was counted before.
    vars.sort((a, b) => (a.line - b.line) || (a.ns < b.ns ? -1 : a.ns > b.ns ? 1 : 0) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    // What has changed since the last snapshot: the editor paints only these
    // elements, the rest of the document is left as it is.
    const changes = this._changes({ inlines, tables, conds, vars });
    /* the headings of the whole document: the list is sent when it changed (the
       consumer keeps the list of the snapshot before otherwise) */
    /* `full`: the consumer has forgotten the lists (another document was opened,
       a view was created, the answer that carried them was dropped as stale) and
       asks for them again - they are sent whatever they are. */
    const full = !!opts.full;
    const headings = this.getHeadings();
    const sendHeadings = full || this._headingsSent !== headings;
    if (sendHeadings) this._headingsSent = headings;
    /* the anchors of the whole document: the list is sent when it changed (the
       consumer keeps the list of the snapshot before otherwise) */
    const anchors = this.getAnchors();
    const sendAnchors = full || this._anchorsSent !== anchors;
    if (sendAnchors) this._anchorsSent = anchors;
    /* the deep headings (a heading inside a quote or a list is a target of a
       link too), the footnotes and the definitions of the reference links: the
       lists of the whole document, each sent when it changed */
    const deep = this.getHeadings(true);
    const sendDeep = full || this._deepSent !== deep;
    if (sendDeep) this._deepSent = deep;
    const fn = this.getFootnotes();
    const sendFn = full || this._fnSent !== fn;
    if (sendFn) this._fnSent = fn;
    const refs = this.getCST().refs || null;
    const sendRefs = full || this._refsSent !== refs;
    if (sendRefs) this._refsSent = refs;
    this._sweepCaches(ranges, lines);
    return {
      version: this.version,
      window: ranges,
      nodes: ast.nodes.filter(keep).map(n => this._nodeOf(n)),
      headings: sendHeadings ? headings : null,
      anchors: sendAnchors ? anchors : null,
      headingsDeep: sendDeep ? deep : null,
      footnotes: sendFn ? fn : null,
      refs: sendRefs ? refs : null,
      entryPoints: ast.nodes.filter(n => n.entry && keep(n)).map(n => n.id),
      inlines, tables, conds, vars, diagnostics, changes,
      /* the elements the last change depends on (the dependency graph): the
         editor can mark exactly these values stale, not every value. */
      invalidated: this.getInvalidated(),
      stats: {
        nodes: ast.nodes.length, units: ast.units.length, vars: nVars, tables: nTables,
        entryPoints: ast.nodes.filter(n => n.entry).length,
        errors: dg.errors, warnings: dg.warnings,
        ms: Math.round((this._c.ms || 0) * 10) / 10
      }
    };
  }

  /** The caches of the derived data of the lines follow the window: what was
      not read while the window was computed is dropped. */
  _sweepCaches(ranges, lines) {
    let winLines = lines.length;
    if (ranges) {
      try { winLines = ranges.reduce((n, [a, b]) => n + (this._m.lineOf(b) - this._m.lineOf(a) + 1), 0); }
      catch (e) { winLines = lines.length; }
    }
    const cap = ranges ? Math.max(MIN_LINE_CACHE, Math.min(MAX_LINE_CACHE, winLines * 4)) : MAX_LINE_CACHE;
    this._tokCache.sweep(cap);
    this._lineCache.sweep(cap);
    this._exprCache.sweep(ranges ? Math.max(MIN_LINE_CACHE, Math.min(MAX_EXPR_CACHE, cap)) : MAX_EXPR_CACHE);
  }

  /**
   * What has changed since the last snapshot: the elements whose value is not
   * the same as it was.  The first snapshot has nothing to compare with, so it
   * returns null (the editor paints everything then).
   * @param {object} now the values of this snapshot
   */
  _changes(now) {
    const prev = this._prev;
    this._prev = now;
    if (!prev) return null;
    const map = (list, key) => { const m = new Map(); for (const x of list) m.set(key(x), x); return m; };
    const pIn = map(prev.inlines, x => x.uid);
    const pCo = map(prev.conds, x => x.uid);
    const pVa = map(prev.vars, x => x.ns + '.' + x.name);
    const pTa = map(prev.tables, x => x.name);
    const changed = {
      inlines: now.inlines.filter(i => { const p = pIn.get(i.uid); return !p || p.value !== i.value || p.error !== i.error; }),
      conds: now.conds.filter(c => { const p = pCo.get(c.uid); return !p || p.value !== c.value; }),
      vars: now.vars.filter(v => { const p = pVa.get(v.ns + '.' + v.name); return !p || p.value !== v.value || p.error !== v.error; }),
      tables: now.tables.filter(t => {
        const p = pTa.get(t.name);
        if (!p || p.rows.length !== t.rows.length) return true;
        for (let r = 0; r < t.rows.length; r++) {
          if (p.rows[r].length !== t.rows[r].length) return true;
          for (let c = 0; c < t.rows[r].length; c++) {
            if (p.rows[r][c].display !== t.rows[r][c].display || p.rows[r][c].error !== t.rows[r][c].error) return true;
          }
        }
        return false;
      })
    };
    // the tables keep their place in the list of the snapshot
    const inTables = new Set(changed.tables);
    changed.tableIndexes = [];
    now.tables.forEach((t, i) => { if (inTables.has(t)) changed.tableIndexes.push(i); });
    // The ranges of the text that have changed: the editor finds by them the
    // blocks of the document that it has to paint again.
    const spans = [];
    for (const x of changed.inlines) if (x.start != null) spans.push([x.start, x.end]);
    for (const x of changed.conds) if (x.start != null) spans.push([x.start, x.end]);
    for (const x of changed.vars) if (x.start != null) spans.push([x.start, x.end]);
    for (const x of changed.tables) if (x.start != null) spans.push([x.start, x.end]);
    spans.sort((a, b) => a[0] - b[0]);
    const ranges = [];
    for (const sp of spans) {
      const last = ranges[ranges.length - 1];
      if (last && sp[0] <= last[1]) { if (sp[1] > last[1]) last[1] = sp[1]; }
      else ranges.push([sp[0], sp[1]]);
    }
    changed.ranges = ranges;
    // The blocks that have changed: the editor paints the blocks, not the
    // elements (the core knows which block holds which value).  The ranges are
    // the places of the blocks in the text.
    const index = this._c.index;
    const blocks = [];
    const inBlocks = new Set();
    const blockOf = new Map();
    const visit = x => {
      if (x.start == null) return null;
      let b = blockOf.get(x);
      if (b === undefined) { b = index.blockAt(x.start); blockOf.set(x, b); }
      if (b && !inBlocks.has(b)) { inBlocks.add(b); blocks.push(b); }
      return b;
    };
    for (const x of changed.inlines) visit(x);
    for (const x of changed.conds) visit(x);
    for (const x of changed.vars) visit(x);
    for (const x of changed.tables) visit(x);
    changed.blockRanges = blocks.map(b => [b.start, b.end]);
    // The blocks that have changed and the values in them: the editor paints
    // the blocks, the core knows the values.
    const nameOf = x => x.uid || (x.ns ? x.ns + '.' + x.name : x.name || '');
    changed.blocks = blocks.map(b => {
      const values = index.valuesOfBlock(b);
      const uids = [];
      for (const x of changed.inlines) if (visit(x) === b) uids.push(nameOf(x));
      for (const x of changed.conds) if (visit(x) === b) uids.push(nameOf(x));
      for (const x of changed.vars) if (visit(x) === b) uids.push(nameOf(x));
      for (const x of changed.tables) if (visit(x) === b) uids.push(nameOf(x));
      return { start: b.start, end: b.end, uids, values: { chips: values.chips.length, conds: values.conds.length, vars: values.vars.length, tables: values.tables.length } };
    });
    return changed;
  }

  /* ---------------- export (export.js, docs/EXPORT.md) ---------------- */

  /** Scenario model + localization table: { scenario, strings, warnings }. */
  exportScenario(opts = {}) { this.evaluate(); return exportScenario(this, opts); }
  /** Tables with computed values: { tables: [{name, data}], warnings }. */
  exportTables() { this.evaluate(); return exportTables(this); }
  /** Export files: { files: [{name, data}], warnings, count } (see exportFiles). */
  exportFiles(opts) { this.evaluate(); return exportFiles(this, opts); }

  /** Round-trip check used by tests and debugging. */
  isLossless() { return printCST(this.getCST()) === this.getText(); }

  /* ---------------- internals ---------------- */

  /** The model changed (a write, an undo, an update of another replica):
      the derived structures are stale, the tree of the blocks is rebuilt from
      the one change when it is asked for. */
  _onModelChange(ev) {
    this.version++;
    this._c = {};
    /* the lists stay: the next call puts them together again from the entries
       of the blocks that are still there; the graph stays too: the next call
       moves it with the text and reads again only what the change touches */
    const merged = this._mergeEdits(ev.edits);
    if (merged) {
      if (this._pendingEdit) {
        /* the tree was not rebuilt after the last change: the new change is
           counted from the text that change has left, the tree still stands at
           the text before it - the two are merged into one change of the tree */
        const joined = this._mergeWithPending(this._pendingEdit, merged);
        if (joined) this._pendingEdit = joined;
        else { this._cst = null; this._pendingEdit = null; }   // they touch: the whole tree is built again
      } else {
        this._pendingEdit = merged;
      }
    }
    this._changedLines = this._linesOfEdits(ev.edits);
    if (this._fullReplace) { this._invalidated = null; this._session = null; this._changedLines = null; }
    this._emit('change', { version: this.version, undo: !!ev.undo, redo: !!ev.redo });
  }

  /** The changes of one transaction as ONE edit of the old text (the tree of
      the blocks is rebuilt from one change).  The edits of a transaction are
      ranges of the OLD text and may stand on the same place (an insertion at
      the start of a deleted range - the way a step of the history comes back):
      the change is the range that holds them all and the text that range has in
      the text of now. */
  _mergeEdits(edits) {
    if (!edits || !edits.length) return null;
    if (edits.length === 1) return edits[0];
    let minStart = Infinity, maxEnd = -1, delta = 0;
    for (const e of edits) {
      if (e.start < minStart) minStart = e.start;
      if (e.end > maxEnd) maxEnd = e.end;
      delta += (e.text || '').length - (e.end - e.start);
    }
    return { start: minStart, end: maxEnd, text: this._m.read(minStart, maxEnd + delta) };
  }

  /** Two changes of one tree as ONE change of it: p is counted from the text
      of the tree, e from the text that p has left.  null when they touch each
      other (the safe way is the full parse). */
  _mergeWithPending(p, e) {
    const pText = p.text || '';
    const dP = pText.length - (p.end - p.start);
    const dE = (e.text || '').length - (e.end - e.start);
    /* a place of the text that p has left, counted from the text of the tree:
       left of the change it is the same, right of it moves by the length the
       change has added, inside the text of the change it is the place of the change */
    const toTree = pos => {
      if (pos <= p.start) return pos;
      if (pos >= p.start + pText.length) return pos - dP;
      return p.start;
    };
    const start = Math.min(p.start, toTree(e.start)), end = Math.max(p.end, toTree(e.end));
    const newLen = (end - start) + dP + dE;
    if (newLen < 0) return null;
    return { start, end, text: this._m.read(start, start + newLen) };
  }

  /** The lines of the NEW text that the changes have touched: the range that
      holds every edit of the old text, counted in the text of now. */
  _linesOfEdits(edits) {
    if (!edits || !edits.length) return null;
    let minStart = Infinity, maxEnd = -1, delta = 0;
    for (const e of edits) {
      if (e.start < minStart) minStart = e.start;
      if (e.end > maxEnd) maxEnd = e.end;
      delta += (e.text || '').length - (e.end - e.start);
    }
    if (minStart === Infinity) return null;
    return { from: this._m.lineOf(minStart), to: this._m.lineOf(Math.max(minStart, maxEnd + delta)) };
  }

  _emit(type, ev) { const s = this._listeners.get(type); if (s) s.forEach(fn => fn(ev, this)); }

  /**
   * Import loader: builds and evaluates the imported document (with cycle
   * protection).  A file that has not changed is not parsed again: the
   * document of the file is kept with the text it was built from.
   */
  _importer() {
    const resolve = this.opts.resolveFile;
    if (!resolve) return null;
    const stack = this.opts._importStack || [];
    const cache = this._importCache || (this._importCache = new Map());
    return file => {
      if (stack.includes(file)) throw new LSError(`Circular import of "${file}"`);
      const text = resolve(file);
      if (text == null) return null;
      let hit = cache.get(file);
      if (!hit || hit.text !== text) {
        const sub = new MarklarDocument(text, { ...this.opts, _importStack: [...stack, file] });
        sub.evaluate();
        hit = { text, sub };
        cache.set(file, hit);
      }
      return { state: hit.sub._c.result.state, ast: hit.sub.getAST() };
    };
  }
}

/** Creates a document. */
function createDocument(text = '', opts = {}) { return new MarklarDocument(text, opts); }

function lineAt(lines, offset) {
  let lo = 0, hi = lines.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (lines[mid].start <= offset) lo = mid; else hi = mid - 1; }
  return lo;
}

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

module.exports = { MarklarDocument, createDocument };
