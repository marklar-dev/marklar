/* Marklar Core - semantic.js
   Dependencies: text, parser, lexer, transitions, diagnostics, values
   Generated from the mono core bundle by tools/extract_core.py. */
/**
 * Marklar Core — Semantic AST.
 *
 * Built from the CST. It describes the meaning of the document:
 *
 *   nodes    — headings (spec "The idea of a node"): id = heading text without spaces,
 *              nested by heading level; `# -> Name` marks an entry point.
 *   units    — Marklar constructs in document order:
 *                assign      x = expr, x += expr, x -= expr, x++, x--
 *                cond        ? (expr) / ? else / lone ?
 *                transition  -> Node, -> ? (cond) A : B
 *                log         :: text
 *                import      import "file#Object" as Alias
 *                bullet      start of a list item (interactive block option)
 *                inline      %name% / %=expr% chips
 *                table       a table (class/objects declaration)
 *                text        plain text of a line (scenario text; used by the exporter)
 *   tables   — table declarations (see tables.js for the object model)
 *   refs     — the definitions of the labels of the reference links
 *              ("[label]: address"): the map "the label → the definition"
 *              (the first definition of a label wins, the rule of the
 *              CommonMark)
 *
 * Each unit knows its node, its governing conditional (`cond`), the bullet it
 * belongs to (`bullet`) and its execution `mode`:
 *   'edit'     executed by the edit-time interpreter
 *   'runtime'  only executed when a scenario runs (transitions, logs, bullet
 *              code and conditional blocks of scenario nodes)
 *   'display'  inline chips: evaluated for display at their position
 *   'text'     text units: never executed by the edit-time interpreter
 *
 * Plain line text is the *rendered* text (Markdown escapes removed), i.e.
 * exactly what the WYSIWYG editor shows: "what you see is what is executed".
 *
 * The tree is built block by block.  A change of the text parses again only the
 * blocks it touches (the tree of the blocks survives it), and the semantic
 * layer builds again only those blocks and the blocks whose context (the
 * node, the condition, the bullet) is not the one they were built with.  The
 * places of the elements of a block are kept relative to the block, so the
 * tail of the document moves with its blocks without a pass over it.
 */
const { unescapeMd, parseHeadingText, nodeKey, matchText, stripInlineMarks, isValidName } = require('./text.js');
const { parseExpression } = require('./parser.js');
const { tokenize } = require('./lexer.js');
const { scanTransitions } = require('./transitions.js');
const { DiagnosticBag } = require('./diagnostics.js');
const { LSError } = require('./values.js');

const NAME = '[A-Za-z][A-Za-z0-9_]*(?:\\.[A-Za-z_][A-Za-z0-9_]*)*';
const RE_IMPORT = /^(\s*)import\s+(["\u201c\u201d\u00ab])([^"\u201c\u201d\u00bb]*)["\u201c\u201d\u00bb]\s*(?:as\s+([A-Za-z][A-Za-z0-9_]*))?\s*$/i;
const RE_IMPORT_LOOSE = /^\s*import\b/i;
const RE_COND = /^(\s*)\?(?=[\s(]|$)(.*)$/;
const RE_INC = new RegExp('^(\\s*)((?:\\.)?' + NAME + ')\\s*(\\+\\+|--)\\s*$');
const RE_ASSIGN = new RegExp('^(\\s*)((?:\\.)?' + NAME + ')(\\s*)(\\+=|-=|=(?!=))(.*)$');

/** The number of the first line of a subtree (the lines of the document). */
function firstLineOf(node) {
  if (node.line != null) return node.line;
  for (const c of (node.children || [])) { const l = firstLineOf(c); if (l != null) return l; }
  return null;
}

/* ---------------- the places: relative to the block ---------------- */

/** The hidden property of a block that keeps the semantic chunk built from it. */
const CHUNK = '__mkChunk';
/** The hidden property of an element that keeps its relative places. */
const REL = '__mkRel';
const PLACES = { start: 's', end: 'e', exprStart: 'es', line: 'l', endLine: 'el' };
const gOff = k => function () { const r = this[REL], v = r[k]; return v == null ? null : r.b.start + v; };
const gLine = k => function () { const r = this[REL], v = r[k]; return v == null ? null : (firstLineOf(r.b) || 0) + v; };
const GETTERS = { start: gOff('s'), end: gOff('e'), exprStart: gOff('es'), line: gLine('l'), endLine: gLine('el') };
const DESCRIPTORS = {};
for (const k of Object.keys(GETTERS)) DESCRIPTORS[k] = { get: GETTERS[k], enumerable: true, configurable: true };

/**
 * Binds the places of an element to its block: the element is built with the
 * places relative to the beginning of the block (the offsets) and to its first
 * line (the numbers of the lines); from now on `start`, `end`, `exprStart`,
 * `line` and `endLine` are the places in the document.  The block is the same
 * object while the text above it changes (the tree of the blocks moves it), so
 * the places of its elements move with it without a pass over the tail.
 * `ch` and `k` are the chunk of the element and its place in it (the order of
 * the elements of the same content).
 */
function bindPlace(o, b, ch, k) {
  const r = { b: b, s: null, e: null, es: null, l: null, el: null, ch: ch || null, k: k || 0 };
  let any = false;
  for (const name of Object.keys(PLACES)) {
    const v = o[name];
    if (v === undefined) continue;
    any = true;
    r[PLACES[name]] = v;
  }
  Object.defineProperty(o, REL, { value: r, enumerable: false, configurable: true, writable: true });
  if (!any) return;
  for (const name of Object.keys(PLACES)) if (o[name] !== undefined) Object.defineProperty(o, name, DESCRIPTORS[name]);
}
/** The block an element belongs to. */
function blockOfElement(o) { return o[REL] ? o[REL].b : null; }

/* ---------------- the identity: the content and the number among the identical ---------------- */

/** The identity of the element with the key `key` that stands at the place `i` among the identical ones. */
function uidAt(prefix, key, i) { const id = prefix + ':' + key; return i ? id + '#' + (i + 1) : id; }

/** Inserts an element into the index of its key (the elements of a key are in the order of the document). */
function keyInsert(map, key, o) {
  let arr = map.get(key);
  if (!arr) { map.set(key, [o]); return 0; }
  const r = o[REL], bs = r.b.start;
  let lo = 0, hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1, m = arr[mid][REL], ms = m.b.start;
    if (ms < bs || (ms === bs && m.k < r.k)) lo = mid + 1; else hi = mid;
  }
  arr.splice(lo, 0, o);
  return lo;
}
/** Removes an element from the index of its key. */
function keyRemove(map, key, o) {
  const arr = map.get(key);
  if (!arr) return;
  const i = arr.indexOf(o);
  if (i >= 0) arr.splice(i, 1);
  if (!arr.length) map.delete(key);
}
/** Counts the names of the elements of a key again (the elements after a change keep their place in the order). */
function renumber(arr, prefix, key, changed) {
  for (let i = 0; i < arr.length; i++) {
    const uid = uidAt(prefix, key, i), o = arr[i];
    if (o.uid === uid) continue;
    Object.defineProperty(o, 'wasUid', { value: o.uid, enumerable: false, configurable: true, writable: true });
    o.uid = uid;
    changed.push(o);
  }
}

/** Inserts an element into a list of elements (the order of the document). */
function unitInsert(list, o) {
  const r = o[REL], bs = r.b.start;
  let lo = 0, hi = list.length;
  while (lo < hi) { const mid = (lo + hi) >> 1, m = list[mid][REL]; if (m.b.start < bs || (m.b.start === bs && m.k < r.k)) lo = mid + 1; else hi = mid; }
  list.splice(lo, 0, o);
}

/** Inserts a chunk into a list of chunks (the order of the document). */
function chunkInsert(list, c) {
  const bs = c.block.start;
  let lo = 0, hi = list.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid].block.start < bs) lo = mid + 1; else hi = mid; }
  list.splice(lo, 0, c);
}
function chunkRemove(list, c) { const i = list.indexOf(c); if (i >= 0) list.splice(i, 1); }

function appendAll(dst, src) { for (let i = 0; i < src.length; i++) dst.push(src[i]); }

/* The content that identifies a unit (its kind and what it says). */
function unitKey(u) {
  const t = u.lineText != null ? u.lineText : '';
  switch (u.kind) {
    case 'assign': return (u.op || '') + ' ' + (u.target ? u.target.text : '') + ' = ' + (u.exprText || '');
    case 'inline': return (u.isExpr ? '=' : '') + (u.raw || '');
    case 'text': return '' + t;
    case 'table': return ((u.table && u.table.name) || '');
    case 'cond': return (u.form || '') + ' ' + (u.exprText || '') + ' ' + t;
    case 'bullet': return (u.marker || '') + ' ' + t;
    case 'transition': return (u.targets || []).map(x => x.text || '').join('>');
    case 'log': return '' + t;
    case 'import': return (u.file || '') + ' ' + (u.alias || '');
    default: return (u.kind || '') + ' ' + t;
  }
}

/** The block forgets its semantic chunk (its tokens were rewritten). */
function forgetChunk(b) { delete b[CHUNK]; }

/**
 * Builds the semantic AST.
 * @param {object} cst document CST (cst.js)
 * @param {string|number} text the source text or its length (the build reads
 *        the text of the lines from the tree, never the whole text)
 * @param {{exprCache?:Map, lineCache?:Map, prev?:object, prevTree?:object}} [opts]
 *        exprCache: reuse parsed expressions between rebuilds; lineCache: reuse
 *        the data of the lines; prev: the AST of the previous build, prevTree:
 *        the tree of the blocks it was built from (the trees between it and
 *        this one tell which blocks left the tree and which were rewritten)
 */
function buildSemantic(cst, text, opts = {}) {
  const textLen = typeof text === 'number' ? text : (text ? text.length : 0);
  const cache = opts.exprCache || new Map();
  // The cache of the data of the lines: it depends only on the content of the
  // line, so the lines that the change did not touch are not read again.
  const lineCache = opts.lineCache || null;
  const prev = opts.prev || null;      // the AST of the previous build (the blocks are the same objects)
  const blocks = cst.children || [];
  const root = { uid: 'global', level: 0, name: 'Global', id: 'Global', key: 'global', entry: false, scenario: false, parent: null, children: [], line: -1, start: 0, end: textLen, isRoot: true };
  let stack = [root];
  let node = root;
  let cond = null;            // open conditional unit in the current node
  let lastIf = null;          // last "? (expr)" for "? else"
  let pendingCond = null;     // a "?" on the line right before a bullet governs that bullet
  let bullet = null;          // current list item (bullet unit)
  // The inline expressions of the line that is being read: they are added
  // after the statement of that line (the comment of a line sees the value
  // that the assignment of the line sets - the order of the execution).
  let pendingInline = null;

  /* ---------- the state of the build ---------- */
  const keyUnits = prev ? prev.__keyUnits : new Map();      // the key of the content of a unit -> its units, in the order of the document
  const nodeKeys = prev ? prev.__nodeKeys : new Map();      // the same for the nodes (their identity)
  const tableKeys = prev ? prev.__tableKeys : new Map();    // the same for the tables
  const byKey = prev ? prev.byKey : new Map();              // the id of a node -> the nodes of that id
  const nodeChunks = prev ? prev.__nodeChunks.slice() : [];
  const tableChunks = prev ? prev.__tableChunks.slice() : [];
  const diagChunks = prev ? prev.__diagChunks.slice() : [];
  const defChunks = prev ? prev.__defChunks.slice() : [];
  const transChunks = prev ? prev.__transChunks.slice() : [];
  const openChunks = [];
  const tableUnits = prev ? prev.__tableUnits.slice() : [];   // the units of the tables, in the order of the document
  const dupDiags = prev ? prev.__dup : new Map();           // the id of a node -> the diagnostics of its duplicates
  const unknownDiags = prev ? prev.__unknown : new Map();   // a transition -> the diagnostics of its unknown targets
  const counts = prev ? { ...prev.__counts } : { imports: 0, editConds: 0 };
  const removed = [], added = [], renumbered = [], nodeRenumbered = [];
  const nodesAdded = [], nodesRemoved = [], nodesMoved = [], modeChanged = [];
  const touchedKeys = new Set(), touchedNodeKeys = new Set(), touchedTableKeys = new Set(), touchedIds = new Set();
  let nodesDirty = false, transDirty = false, refsDirty = false;
  let curBlock = null, curChunk = null, curFl = 0;
  let U = [], N = [], T = [];
  let bag = new DiagnosticBag();
  let builtUnits = [];

  /** The diagnostics of the block that is being built (the places are relative to it). */
  const diag = (sev, code, message, where) => {
    const d = bag.add(sev, code, message, where);
    bindPlace(d, curBlock);
    if (where.node && typeof where.node === 'object') {
      const n = where.node;
      Object.defineProperty(d, 'node', { enumerable: true, configurable: true, get: function () { return n.uid; } });
    }
    return d;
  };
  /** A diagnostic that is not raised by the block itself (its places are given in the document). */
  const absDiag = (b, sev, code, message, where) => {
    const w = { ...where };
    const fl = firstLineOf(b) || 0;
    for (const k of ['start', 'end', 'exprStart']) if (typeof w[k] === 'number') w[k] -= b.start;
    for (const k of ['line', 'endLine']) if (typeof w[k] === 'number') w[k] -= fl;
    const d = new DiagnosticBag().add(sev, code, message, w);
    bindPlace(d, b);
    if (w.node && typeof w.node === 'object') {
      const n = w.node;
      Object.defineProperty(d, 'node', { enumerable: true, configurable: true, get: function () { return n.uid; } });
    }
    return d;
  };

  /** Parses an expression with caching; reports syntax errors. */
  const parse = (src, base, where) => {
    let r = cache.get(src);
    if (!r) {
      try { r = parseExpression(src); } catch (e) { r = { error: e }; }
      cache.set(src, r);
    }
    if (r.error) { report(r.error, base, where); return null; }
    r.errors.forEach(e => report(e, base, where, 'warning'));
    return r.ast;
  };
  const report = (e, base, where, sev = 'error') => {
    const start = base + (e.start ?? 0), end = base + (e.end ?? (e.start ?? 0) + 1);
    diag(sev, e.code || 'syntax', e.message, { ...where, start, end });
  };

  const addUnit = (u) => {
    u.ukey = unitKey(u);
    u.node = node;
    u.cond = u.cond === undefined ? cond : u.cond;
    u.bullet = u.bullet === undefined ? bullet : u.bullet;
    bindPlace(u, curBlock, curChunk, U.length);
    U.push(u);
    added.push(u);
    u.uid = uidAt('u', u.ukey, keyInsert(keyUnits, u.ukey, u));
    touchedKeys.add(u.ukey);
    if (u.kind === 'import') counts.imports++;
    if (u.kind === 'table') unitInsert(tableUnits, u);
    return u;
  };

  /* ---------- the lines of the blocks that are built again (read on demand) ---------- */
  const stream = [];
  const groups = [];           // by the number of the block: the range of the stream of the block
  let filled = 0;              // the number of the blocks whose lines are in the stream
  const linesOf = b => {
    const out = [];
    if (b.type === 'list') {
      for (const item of b.children) {
        item.children.forEach((ln, k) => out.push({ kind: ln.children[0] && ln.children[0].kind === 'space' ? 'blank' : 'content', block: 'list', item, group: item, first: k === 0, ln, blk: b }));
      }
    } else if (b.type === 'paragraph') b.children.forEach(ln => out.push({ kind: 'content', block: 'paragraph', group: b, ln, blk: b }));
    else if (b.type === 'blank') out.push({ kind: 'blank', block: 'blank', ln: b.children[0], blk: b });
    else out.push({ kind: b.type, block: b.type, b, blk: b });
    return out;
  };
  const groupOf = bi => {
    while (filled <= bi) {
      const from = stream.length;
      for (const e of linesOf(blocks[filled])) stream.push(e);
      groups.push({ from: from, to: stream.length });
      filled++;
    }
    return groups[bi];
  };
  /** The line of the stream with the number k (the statement of a block may read the lines of the blocks under it). */
  const entryAt = k => {
    while (stream.length <= k && filled < blocks.length) groupOf(filled);
    return stream[k];
  };

  const ctxNow = () => ({ node, cond, lastIf, pendingCond, bullet, stack: stack.slice() });
  // the root of the tree is a new object in every run - it is the same scope
  const sameNode = (a, b) => a === b || (a && b && a.isRoot && b.isRoot);
  const sameCtxLive = (a) => sameNode(a.node, node) && a.cond === cond && a.lastIf === lastIf &&
    a.pendingCond === pendingCond && a.bullet === bullet &&
    a.stack.length === stack.length && a.stack.every((x, i) => sameNode(x, stack[i]));
  /* A block that is not built again is kept with its chunk: the build goes on
     from the context that chunk has left (the root is the root of this build). */
  const adoptCtx = (c) => {
    node = c.node && c.node.isRoot ? root : c.node;
    cond = c.cond; lastIf = c.lastIf; pendingCond = c.pendingCond; bullet = c.bullet;
    stack = c.stack.map(x => (x && x.isRoot ? root : x));
  };
  /* The elements of the chunk of the previous build leave the indexes. */
  const dropChunk = (p) => {
    for (const u of p.units) {
      keyRemove(keyUnits, u.ukey, u);
      touchedKeys.add(u.ukey);
      removed.push(u);
      if (u.kind === 'import') counts.imports--;
      if (u.kind === 'cond' && u.mode === 'edit') counts.editConds--;
      if (u.kind === 'table') { const i = tableUnits.indexOf(u); if (i >= 0) tableUnits.splice(i, 1); }
    }
    for (const n of p.nodes) {
      keyRemove(nodeKeys, n.ukey, n);
      nodesRemoved.push(n);
      touchedNodeKeys.add(n.ukey);
      if (n.key) { keyRemove(byKey, n.key, n); touchedIds.add(n.key); }
    }
    for (const t of p.tables) { keyRemove(tableKeys, t.ukey, t); touchedTableKeys.add(t.ukey); }
    if (p.nodes.length) { chunkRemove(nodeChunks, p); nodesDirty = true; }
    if (p.tables.length) chunkRemove(tableChunks, p);
    if (p.diags.length) chunkRemove(diagChunks, p);
    if (p.defs) { chunkRemove(defChunks, p); refsDirty = true; }
    let hadTrans = false;
    for (const u of p.units) if (u.kind === 'transition') { hadTrans = true; break; }
    if (hadTrans) { chunkRemove(transChunks, p); transDirty = true; }
  };
  /* The blocks that left the tree and the blocks whose tokens were rewritten
     since the tree of the previous build: the chain of the trees tells.  What
     was built from a block that left leaves the indexes with it. */
  const rewritten = new Set();
  if (prev) {
    const stop = opts.prevTree || cst;
    for (let t = cst; t && t !== stop; t = t.base) {
      for (const b of (t.dropped || [])) { const p = b[CHUNK]; if (p) { dropChunk(p); forgetChunk(b); } }
      for (const b of (t.refRewritten || [])) rewritten.add(b);
    }
  }

  /* ---------- the blocks that must be built again ---------- */
  // The tree of the blocks knows which blocks were parsed again and which had
  // their tokens rewritten by the resolution of the reference links.  A block
  // that was parsed again is a new object (it has no chunk); the chunk of a
  // rewritten block is dropped by the document.
  const marks = [];
  const rb = cst.rebuilt;
  if (prev) {
    const set = new Set();
    if (rb) {
      for (let i = rb.from; i <= rb.to; i++) set.add(i);
      for (const i of (rb.rewritten || [])) set.add(i);
      // a statement that runs into the blocks under it reads their lines: when
      // they are built again, the block of the statement is built again too
      for (const c of prev.__open) {
        const i = blocks.indexOf(c.block);
        if (i >= 0 && i < rb.from) for (let k = i; k < rb.from; k++) set.add(k);
      }
    } else set.add(0);
    for (const i of set) marks.push(i);
    marks.sort((a, b) => a - b);
  }

  /* The chunks that may be kept: only those that were built by a build of this
     chain.  A block that comes back with the tree (an undo) carries the chunk
     of a build that is not in the chain: its elements were never announced as
     added, and whoever keeps the state of the document would not know them. */
  const knownBuilds = new Set();
  for (let a = prev; a; a = a.__change ? a.__change.prev : null) knownBuilds.add(a);
  const builtChunks = [];

  /* ---------- the blocks ---------- */
  const units = [];            // the units of the document, in the order of the blocks
  let mi = 0;
  let prevOpen = false;        // the statement of the block before runs into this one
  let carry = 0;               // the number of the lines of this block that statement has read

  for (let bi = 0; bi < blocks.length; bi++) {
    const b = blocks[bi];
    const p = prev ? b[CHUNK] : null;
    const atMark = bi === marks[mi];
    const marked = !prev || atMark || rewritten.has(b);
    if (atMark) mi++;
    else if (p && knownBuilds.has(p.ast) && !p.open && !prevOpen && carry === 0 && sameCtxLive(p.ctxIn)) {
      // the block is not built again: its chunk is kept and the build goes on
      // from the context that chunk has left
      appendAll(units, p.units);
      adoptCtx(p.ctxOut);
      prevOpen = p.open; carry = p.spill;
      continue;
    }

    const g = groupOf(bi);
    if (carry >= g.to - g.from) {
      // every line of the block is a part of the statement before: the block
      // has no elements of its own, the chunk it had is gone
      carry -= g.to - g.from;
      if (p) { dropChunk(p); forgetChunk(b); }
      continue;
    }
    const startAt = g.from + carry;
    curBlock = b;
    curFl = firstLineOf(b) || 0;
    const chunk = { block: b, units: null, nodes: null, tables: null, diags: null, defs: null, ctxIn: ctxNow(), ctxOut: null,
      open: false, spill: 0 };
    curChunk = chunk;
    U = []; N = []; T = [];
    bag = new DiagnosticBag();
    // the elements of the chunk of the previous build leave the indexes
    if (p) dropChunk(p);
    let spillEnd = -1;

    for (let si = startAt; si < g.to; si++) {
      const s = stream[si];

      if (s.kind === 'heading') {
        const ln = s.b.children[0];
        const content = ln.children.filter(t => t.kind !== 'indent' && t.kind !== 'marker' && t.kind !== 'eol');
        const raw = content.map(t => t.text).join('');
        const h = parseHeadingText(raw);
        const level = s.b.level;
        while (stack.length > 1 && stack[stack.length - 1].level >= level) stack.pop();
        const parent = stack[stack.length - 1];
        const nd = { ukey: h.key || h.name || '', uid: '', level, name: h.name, id: h.id, key: h.key, entry: h.entry, scenario: false, parent, children: [], line: ln.line - curFl, start: 0, end: b.end - b.start, isRoot: false };
        bindPlace(nd, b, chunk, N.length);
        N.push(nd);
        nodesAdded.push(nd);
        nd.uid = uidAt('n', nd.ukey, keyInsert(nodeKeys, nd.ukey, nd));
        touchedNodeKeys.add(nd.ukey);
        if (nd.key) { keyInsert(byKey, nd.key, nd); touchedIds.add(nd.key); }
        stack.push(nd);
        node = nd; cond = null; lastIf = null; pendingCond = null; bullet = null;
        if (!h.key) diag('info', 'empty-node', 'Heading without text: the node has no id', { line: ln.line - curFl, start: 0, end: b.end - b.start, node: nd });
        inlineUnits(content, ln, 'heading');
        continue;
      }

      if (s.kind === 'table') { buildTable(b); continue; }
      if (s.kind === 'blockquote') { s.b.children.forEach(ln => inlineUnits(ln.children, ln, 'quote')); continue; }
      if (s.kind === 'fence' || s.kind === 'comment' || s.kind === 'hr') continue;
      // The definition of a footnote ("[^label]: text") is a note at the side of
      // the text, not a part of the scenario: it has no units of its own (the
      // reference to it is cut from the text of the line - see renderPlain).
      if (s.kind === 'footnoteDef') continue;
      if (s.kind === 'linkDef') {
        // The definitions of the labels of the reference links ("[label]: address"):
        // they are the service blocks of the document.  They are not a text of
        // the scenario, but they are the definitions of the document: they are
        // kept in the tree of the semantic AST.
        chunk.defs = s.b.defs || [];
        refsDirty = true;
        continue;
      }
      if (s.kind === 'blank') {
        // an empty line is not a border of the block of the operator "?": the
        // condition stands until the nearest bullet (the specification of
        // Marklar: the block of the operator goes "to the nearest bullet")
        // the end of a list closes its last bullet together with conditionals opened inside it
        if (s.block === 'blank' && bullet) { bullet = null; cond = null; lastIf = null; }
        continue;
      }

      // ---- content line (paragraph or list item) ----
      const ln = s.ln;
      const inBullet = s.block === 'list' && s.first;
      if (inBullet) {
        // a bullet interrupts an open conditional; a "?" right before it governs the bullet itself
        const bc = pendingCond;
        cond = null; lastIf = bc && bc.form === 'if' ? bc : null;
        bullet = null;
        bullet = addUnit({ kind: 'bullet', marker: s.item.marker, line: ln.line - curFl, start: s.item.start - b.start, end: s.item.end - b.start, cond: bc, bullet: null, lineText: '' });
        pendingCond = null;
      } else if (s.block === 'paragraph' && bullet) {
        bullet = null; cond = null;
      }
      const content = ln.children.filter(t => t.kind !== 'indent' && t.kind !== 'marker' && t.kind !== 'eol');
      pendingInline = [];
      try {
      inlineUnits(content, ln, s.block);
      const L = lineData(content, lineCache, ln.start - b.start);
      if (bullet && s.first) bullet.lineText = L.matched;
      const where = { line: ln.line - curFl, lineText: L.matched, node };
      const code = L.code;
      if (!code.trim()) { pendingCond = null; continue; }
      let m;

      if (!inBullet && (m = code.match(RE_IMPORT))) {
        const [file, object] = m[3].split('#');
        addUnit({ kind: 'import', file: file.trim(), object: (object || '').trim(), alias: m[4] || null, line: ln.line - curFl, start: L.map(m[1].length), end: L.mapEnd(code.length), ...where });
        pendingCond = null; continue;
      }
      if (RE_IMPORT_LOOSE.test(code) && /["\u201c\u201d]/.test(code)) {
        diag('error', 'syntax', 'Invalid import. Use: import "file#Object" as Alias', { ...where, start: L.map(0), end: L.mapEnd(code.length) });
        pendingCond = null; continue;
      }

      if ((m = code.match(RE_COND))) {
        const rest = m[2].trim();
        const qAt = m[1].length;
        const u = { kind: 'cond', line: ln.line - curFl, start: L.map(qAt), end: L.mapEnd(code.length), cond: null, ...where };
        if (!rest) u.form = 'close';
        else if (/^else$/i.test(rest)) {
          u.form = 'else'; u.ifUnit = lastIf;
          if (!lastIf) diag('warning', 'else-without-if', '"? else" without a preceding "? (condition)"', { ...where, start: u.start, end: u.end });
        } else {
          u.form = 'if';
          const exprAt = m[2].indexOf(rest) + qAt + 1;
          u.exprText = rest;
          u.exprStart = L.map(exprAt);
          if (!rest.startsWith('(')) diag('error', 'syntax', 'Expected a condition in parentheses: ? (expression)', { ...where, start: L.map(exprAt), end: L.mapEnd(code.length) });
          u.expr = parse(rest, L.map(exprAt), where);
        }
        addUnit(u);
        if (u.form === 'if') lastIf = u;
        cond = u.form === 'close' ? null : u;
        if (u.form === 'close') lastIf = null;
        pendingCond = u.form === 'close' ? null : u;
        // a "?" on the last line of a bullet governs the *next* bullet (via pendingCond)
        continue;
      }
      pendingCond = null;

      if (!inBullet && (m = code.match(RE_INC))) {
        addUnit({ kind: 'assign', op: m[3], target: targetOf(m[2]), exprText: '', expr: null, line: ln.line - curFl, start: L.map(m[1].length), end: L.mapEnd(code.trimEnd().length), ...where });
        continue;
      }

      if (!inBullet && (m = code.match(RE_ASSIGN))) {
        let exprText = m[5];
        let exprAt = m[1].length + m[2].length + m[3].length + m[4].length;
        let end = L.mapEnd(code.length);
        let endLine = ln.line - curFl;   // the last line of the statement (a string may continue)
        // a string value may continue on the next lines (spec: manual line breaks become \n)
        if (unterminatedString(exprText)) {
          let k = si + 1, acc = exprText;
          for (;;) {
            const sk = entryAt(k);
            if (!sk || (sk.kind !== 'content' && sk.kind !== 'blank')) break;
            const ct = sk.kind === 'blank' ? '' : renderLine(sk.ln.children.filter(t => t.kind !== 'indent' && t.kind !== 'marker' && t.kind !== 'eol')).code;
            acc += '\n' + ct;
            if (!unterminatedString(acc)) { exprText = acc; end = sk.ln.end - b.start; endLine = sk.ln.line - curFl; si = k; spillEnd = k + 1; break; }
            k++;
          }
        }
        const exprStart = L.map(exprAt + (exprText.length - exprText.trimStart().length));
        const u = { kind: 'assign', op: m[4], target: targetOf(m[2]), exprText: exprText.trim(), line: ln.line - curFl, endLine, start: L.map(m[1].length), end, exprStart, ...where };
        if (!u.exprText) diag('error', 'syntax', 'Missing value after "' + m[4] + '"', { ...where, start: u.start, end: u.end });
        else u.expr = parse(u.exprText, exprStart, where);
        addUnit(u);
        continue;
      }

      // plain text of the line (shown to the user when a scenario runs) and the "::" dialog log text,
      // both without "-> Target" parts; inline %expressions% stay in the text in source form.
      // Order inside a line: text, log, transitions.
      const plain = L.split;
      if (plain.text) addUnit({ kind: 'text', text: plain.text, group: s.group, first: !!s.first, line: ln.line - curFl, start: ln.start - b.start, end: ln.end - b.start, ...where });
      const lg = code.indexOf('::');
      if (lg >= 0) addUnit({ kind: 'log', text: plain.log ?? code.slice(lg + 2).trim(), line: ln.line - curFl, start: L.map(lg), end: L.mapEnd(code.length), ...where });

      // transitions anywhere in the line
      for (const t of L.transitions) {
        const u = { kind: 'transition', line: ln.line - curFl, start: L.map(t.arrowStart), end: L.mapEnd(t.end), targets: t.targets.map(x => ({ ...x, start: L.map(x.start), end: L.mapEnd(x.end) })), ternary: null, ...where };
        if (t.ternary) {
          let ct = t.ternary.condText;
          const opens = (ct.match(/\(/g) || []).length, closes = (ct.match(/\)/g) || []).length;
          if (opens > closes) { diag('warning', 'syntax', 'Missing ")" after the condition', { ...where, start: L.map(t.ternary.condStart), end: L.mapEnd(t.ternary.condStart + ct.length) }); ct += ')'.repeat(opens - closes); }
          if (t.targets.length < 2) diag('error', 'syntax', 'Expected "-> ? (condition) NodeA : NodeB"', { ...where, start: u.start, end: u.end });
          u.ternary = { condText: ct, expr: ct ? parse(ct, L.map(t.ternary.condStart), where) : null };
        } else if (!t.targets.length) diag('error', 'syntax', 'Missing node id after "->"', { ...where, start: u.start, end: u.end });
        addUnit(u);
        for (const tg of u.targets) bindPlace(tg, b);
      }
      } finally {
        // the inline expressions of the line go after its statement: the value
        // that the comment of the line shows is the value after the assignment
        // of that line (the order of the execution)
        const queue = pendingInline; pendingInline = null;
        for (const u of queue) addUnit(u);
      }
    }

    // the chunk of the block is closed
    chunk.units = U; chunk.nodes = N; chunk.tables = T; chunk.diags = bag.items;
    chunk.ctxOut = ctxNow();
    const next = spillEnd > g.to ? spillEnd : g.to;      // the first line that was not read
    chunk.open = next > g.to;
    chunk.spill = next - g.to;
    b[CHUNK] = chunk;
    builtChunks.push(chunk);
    if (N.length) { chunkInsert(nodeChunks, chunk); nodesDirty = true; }
    if (T.length) chunkInsert(tableChunks, chunk);
    if (chunk.diags.length) chunkInsert(diagChunks, chunk);
    if (chunk.defs) chunkInsert(defChunks, chunk);
    let hasTrans = false;
    for (const u of U) if (u.kind === 'transition') { hasTrans = true; break; }
    if (hasTrans) { chunkInsert(transChunks, chunk); transDirty = true; }
    if (chunk.open) openChunks.push(chunk);
    appendAll(units, U);
    appendAll(builtUnits, U);
    carry = chunk.spill;
    prevOpen = chunk.open;
  }
  curBlock = null; curChunk = null;

  /* ---------- the arrays ---------- */
  const nodes = [], tables = [];
  for (const c of nodeChunks) appendAll(nodes, c.nodes);
  for (const c of tableChunks) appendAll(tables, c.tables);

  /* ---------- the tree of the nodes (the parent and the children of every node) ---------- */
  for (const n of nodes) n.children.length = 0;
  root.children.length = 0;
  {
    const st = [root];
    for (const n of nodes) {
      while (st.length > 1 && st[st.length - 1].level >= n.level) st.pop();
      const p = st[st.length - 1];
      if (!sameNode(n.parent, p)) nodesMoved.push(n);   // the scope of the node has moved (the root of the tree is a new object in every build)
      n.parent = p;
      p.children.push(n);
      st.push(n);
    }
  }

  /* ---------- the names: the elements after a change keep their number among the identical ---------- */
  for (const k of touchedKeys) { const a = keyUnits.get(k); if (a) renumber(a, 'u', k, renumbered); }
  for (const k of touchedNodeKeys) { const a = nodeKeys.get(k); if (a) renumber(a, 'n', k, nodeRenumbered); }
  for (const k of touchedTableKeys) { const a = tableKeys.get(k); if (a) renumber(a, 't', k, []); }

  /* ---------- the nodes of one id ---------- */
  for (const k of touchedIds) {
    dupDiags.delete(k);
    const list = byKey.get(k);
    if (!list || list.length < 2) continue;
    const ds = [];
    for (let i = 1; i < list.length; i++) {
      const n = list[i];
      ds.push(absDiag(n[REL].b, 'info', 'duplicate-node', 'Node id "' + list[0].id + '" is used by several headings; transitions go to the first one', { line: n.line, start: n.start, end: n.end, node: n, lineText: n.name }));
    }
    dupDiags.set(k, ds);
  }

  /* ---------- the scenario nodes and the execution modes ---------- */
  let flagsChanged = false;
  if (nodesDirty || transDirty) {
    const was = nodes.map(n => n.scenario);
    for (const n of nodes) n.scenario = false;
    const markScenario = n => { if (n.scenario) return; n.scenario = true; n.children.forEach(markScenario); };
    for (const n of nodes) if (n.entry) markScenario(n);
    unknownDiags.clear();
    for (const c of transChunks) {
      for (const u of c.units) {
        if (u.kind !== 'transition') continue;
        const ds = [];
        for (const t of u.targets) {
          const hit = byKey.get(t.key);
          t.node = hit ? hit[0].uid : null;
          if (hit) hit[0].scenario = true;
          else ds.push(absDiag(c.block, 'warning', 'unknown-node', 'Node "' + t.text + '" not found', { line: u.line, start: t.start, end: t.end, node: u.node, lineText: u.lineText }));
        }
        if (ds.length) unknownDiags.set(u, ds);
      }
    }
    flagsChanged = nodes.some((n, i) => n.scenario !== was[i]);
  }
  const modeOf = u => {
    if (u.kind === 'inline') return 'display';
    if (u.kind === 'text') return 'text';
    if (u.kind === 'transition' || u.kind === 'log') return 'runtime';
    if (u.kind === 'import' || u.kind === 'table') return 'edit';
    if (u.node.scenario && (u.bullet || u.cond || u.kind === 'cond' || u.kind === 'bullet')) return 'runtime';
    return 'edit';
  };
  if (flagsChanged) {
    for (const u of units) {
      const m = modeOf(u);
      if (m === u.mode) continue;
      if (u.kind === 'cond') { if (u.mode === 'edit') counts.editConds--; if (m === 'edit') counts.editConds++; }
      u.mode = m;
      modeChanged.push(u);
    }
  } else for (const u of builtUnits) u.mode = modeOf(u);
  for (const u of builtUnits) if (u.kind === 'cond' && u.mode === 'edit') counts.editConds++;

  /* ---------- the definitions of the labels of the links ---------- */
  let refs = prev ? prev.refs : new Map();
  if (!prev || refsDirty) {
    refs = new Map();
    for (const c of defChunks) for (const d of c.defs) if (!refs.has(d.label)) refs.set(d.label, d);
  }

  // The blocks of the CST are the blocks of the document: every unit lies in
  // one of them.  The block is what the editor paints, and what the index of
  // the elements needs (see elementindex.js).
  const ast = { root, nodes, units, tables, byKey, refs, blocks };
  for (const c of builtChunks) c.ast = ast;      // the chunks of this build know it
  Object.defineProperty(ast, 'diagnostics', {
    enumerable: true, configurable: true,
    get() {
      const out = new DiagnosticBag();
      for (const c of this.__diagChunks) for (const d of c.diags) out.push(d);
      for (const ds of this.__dup.values()) for (const d of ds) out.push(d);
      for (const ds of this.__unknown.values()) for (const d of ds) out.push(d);
      return out;
    }
  });
  Object.defineProperties(ast, {
    __keyUnits: { value: keyUnits }, __nodeKeys: { value: nodeKeys }, __tableKeys: { value: tableKeys },
    __nodeChunks: { value: nodeChunks }, __tableChunks: { value: tableChunks }, __diagChunks: { value: diagChunks },
    __defChunks: { value: defChunks }, __transChunks: { value: transChunks }, __open: { value: openChunks },
    __tableUnits: { value: tableUnits },
    __dup: { value: dupDiags }, __unknown: { value: unknownDiags }, __counts: { value: counts },
    __change: { value: { prev, removed, added, renumbered, nodeRenumbered, nodesAdded, nodesRemoved, nodesMoved, modeChanged } }
  });
  return ast;

  /* ---------- inline %expressions% in a line (including comments) ---------- */
  function inlineUnits(content, ln, container) {
    let lineText = null;   // display text of the line, computed on demand (for diagnostics)
    const lt = () => (lineText ??= lineData(content, lineCache, ln.start - curBlock.start).matched);
    for (const t of content) {
      if (t.kind === 'inlineExpr') addInline(t.text, ln.start - curBlock.start + t.start, ln, container, false, lt());
      else if (t.kind === 'comment') {
        const re = /(^|[^\\%\w])%(=[^%\n]+?|[A-Za-z][A-Za-z0-9_.]*)%/g;
        let m;
        while ((m = re.exec(t.text))) addInline(m[0].slice(m[1].length), ln.start - curBlock.start + t.start + m.index + m[1].length, ln, container, true, lt());
      }
    }
  }
  function addInline(raw, start, ln, container, inComment, lineText) {
    const body = raw.slice(1, -1);
    const isExpr = body.startsWith('=');
    const exprText = isExpr ? unescapeMd(body.slice(1)).trim() : body;
    const where = { line: ln.line - curFl, lineText, node };
    const u = { kind: 'inline', raw: body, exprText, isExpr, container, inComment, line: ln.line - curFl, start, end: start + raw.length, cond: null, bullet: null, ...where };
    u.cond = null;
    u.expr = exprText ? parse(exprText, start + 1 + (isExpr ? 1 : 0), where) : null;
    if (!exprText) diag('error', 'syntax', 'Empty inline expression', { ...where, start, end: u.end });
    // the unit of the line that is being read waits for the statement of that
    // line (the comment sees the value that the assignment of the line sets)
    if (pendingInline) pendingInline.push(u); else addUnit(u);
  }

  /* ---------- tables ---------- */
  function buildTable(b) {
    const rows = [];
    let header = null;
    const all = [];
    for (const ln of b.children) {
      if (!ln.row) continue;
      const cells = ln.children.filter(c => c.type === 'cell');
      const row = cells.map((c, ci) => {
        const content = c.children;
        inlineUnits(content, ln, 'cell');
        const L = lineData(content.filter(t => t.kind !== 'comment'), lineCache, ln.start - b.start);
        const shown = L.code.trim();
        const lead = L.code.length - L.code.trimStart().length;
        const cell = { text: shown, line: ln.line - curFl, start: ln.start + c.start - b.start, end: ln.start + c.end - b.start, col: ci, formula: false, expr: null, exprText: '' };
        if (shown.startsWith('=') && header) {
          cell.formula = true;
          cell.exprText = shown.slice(1).trim();
          const where = { line: ln.line - curFl, lineText: L.matched, node };
          if (!cell.exprText) diag('error', 'syntax', 'Empty formula', { ...where, start: c.start, end: c.end });
          else {
            cell.exprStart = L.map(lead + 1 + (shown.slice(1).length - shown.slice(1).trimStart().length));
            cell.lineText = where.lineText;
            cell.expr = parse(cell.exprText, cell.exprStart, where);
          }
        }
        all.push(cell);
        return cell;
      });
      if (!header) header = row; else rows.push(row);
    }
    // strip the row of an empty leading/trailing pipe-only table edge
    const lastLine = b.children.length ? b.children[b.children.length - 1].line : b.children[0].line;
    const nameText = header[0] ? header[0].text : '';
    const name = nameText.replace(/\s+/g, '');
    // the identity of a table is built from its name: it survives the rebuild
    // of the tree and the removal of another table
    const table = { uid: '', ukey: name, node, line: b.children[0].line - curFl, endLine: lastLine - curFl, start: 0, end: b.end - b.start, header, rows };
    table.name = name;
    table.valid = isValidName(table.name) && !table.name.includes('.');
    if (nameText && !table.valid) diag('info', 'table-name', 'Table name "' + nameText + '" is not a valid id: the table is addressable only from its own formulas', { line: table.line, start: header[0].start, end: header[0].end, node, lineText: '' });
    for (const c of all) bindPlace(c, b);
    bindPlace(table, b, curChunk, T.length);
    T.push(table);
    table.uid = uidAt('t', name, keyInsert(tableKeys, name, table));
    touchedTableKeys.add(name);
    addUnit({ kind: 'table', table, line: b.children[0].line - curFl, endLine: lastLine - curFl, start: 0, end: b.end - b.start, cond: null, bullet: null, lineText: '' });
  }
}

/* ------------------------------------------------------------------ helpers */

/**
 * Text of a line as the reader sees it: formatting marks, escapes, comments and
 * anchors removed, links reduced to their label; %expressions% kept verbatim.
 */
function renderPlain(tokens) {
  let s = '';
  for (const t of tokens) {
    if (t.kind === 'comment' || t.kind === 'anchor' || t.kind === 'eol' || t.kind === 'indent' || t.kind === 'marker') continue;
    if (t.kind === 'text') {
      s += unescapeMd(stripInlineMarks(t.text
        .replace(/!\[[^\]]*\]\([^)]*\)/g, '')                // images
        .replace(/(^|[^\\])\[([^\]]*)\]\([^)]*\)/g, '$1$2')));  // [label](url) → label
    } else if (t.kind === 'code') s += t.text.replace(/^`+|`+$/g, '');
    else if (t.kind === 'wiki') s += t.text.slice(2, -2).split('|').pop();
    else if (t.kind === 'footnoteRef') {
      // The reference to a footnote is not a text of the reader: the note
      // stands at the side of the text.  The space before it is cut with it.
      s = s.replace(/[ \t]$/, '');
    }
    else s += t.text;                                          // inlineExpr and others: verbatim
  }
  return s;
}
/** Splits plain line text into the shown text and the "::" log text, dropping "-> Target" parts. */
function splitPlain(plain) {
  const strip = str => {
    let out = '', at = 0;
    for (const t of scanTransitions(str)) { out += str.slice(at, t.start); at = t.end; }
    return (out + str.slice(at)).replace(/\s+/g, ' ').trim();
  };
  const lg = plain.indexOf('::');
  return lg < 0 ? { text: strip(plain), log: null } : { text: strip(plain.slice(0, lg)), log: strip(plain.slice(lg + 2)) };
}

/** "x" / ".x" / "this.x" / "Global.x" → { prefix, path, text } */
function targetOf(text) {
  let path = text.split('.');
  let prefix = null;
  if (path[0] === '') { prefix = 'this'; path = path.slice(1); }
  else if (path.length > 1 && path[0].toLowerCase() === 'this') { prefix = 'this'; path = path.slice(1); }
  else if (path.length > 1 && path[0].toLowerCase() === 'global') { prefix = 'global'; path = path.slice(1); }
  return { prefix, path, text };
}

function unterminatedString(src) {
  try { tokenize(src); return false; } catch (e) { return e instanceof LSError && /Unterminated string/.test(e.message); }
}

/**
 * Renders the content tokens of a line:
 *   code    — text used for Marklar statements: escapes removed, comment and anchor dropped,
 *             inline expressions and code spans kept verbatim
 *   display — text as shown by the editor (formatting marks removed), for matching
 *   map(i)  — source offset of character i of `code`
 */
function renderLine(tokens) {
  let code = '';
  const offs = [];
  let display = '';
  for (const t of tokens) {
    if (t.kind === 'comment' || t.kind === 'anchor' || t.kind === 'eol' || t.kind === 'indent' || t.kind === 'marker') continue;
    if (t.kind === 'text') {
      const s = t.text;
      for (let i = 0; i < s.length; i++) {
        if (s[i] === '\\' && i + 1 < s.length && /[!-/:-@[-`{-~]/.test(s[i + 1])) { code += s[i + 1]; offs.push(t.start + i + 1); i++; continue; }
        code += s[i]; offs.push(t.start + i);
      }
      display += stripInlineMarks(t.text);
    } else if (t.kind === 'footnoteRef') {
      // The reference to a footnote is not a part of the statement of Marklar:
      // it is cut with the space before it (the places of the code keep their
      // meaning: the last place belongs to the space that is cut).
      if (code.endsWith(' ')) { code = code.slice(0, -1); offs.pop(); }
      if (display.endsWith(' ')) display = display.slice(0, -1);
    } else {
      for (let i = 0; i < t.text.length; i++) { code += t.text[i]; offs.push(t.start + i); }
      if (t.kind === 'code') display += t.text.replace(/^`+|`+$/g, '');
      else if (t.kind === 'wiki') display += t.text.slice(2, -2).split('|').pop();
    }
  }
  const last = tokens.length ? tokens[tokens.length - 1] : null;
  const endOff = offs.length ? offs[offs.length - 1] + 1 : (last ? last.start : 0);
  return {
    code,
    display: unescapeMd(display),
    offs,
    endOff,
    map: i => (i < offs.length ? offs[i] : endOff),
    mapEnd: i => (i <= 0 ? (offs[0] ?? endOff) : (offs[i - 1] ?? endOff - 1) + 1)
  };
}

/**
 * The key of the content of a line: the text of the content.  The kinds of the
 * tokens are a function of the text (the tokenizer is deterministic), so the
 * text alone is enough — with one exception: a comment is only a token when
 * the tokenizer was asked for comments, and the text of a line with a comment
 * and the text of the same line without it are read differently.
 */
function contentKey(content) {
  let key = '';
  let comment = false;
  for (const t of content) {
    key += t.text;
    if (t.kind === 'comment') comment = true;
  }
  return comment ? key + '\u0001c' : key;
}

/**
 * Binds the data of a line to the place of the line in the text: the offsets
 * are kept relative to the beginning of the content, so the data of a line
 * that was moved (the text above it grew) is still good.
 */
function bindLine(rel, base) {
  const offs = rel.offs;
  const endRel = rel.endRel;
  return {
    code: rel.code,
    display: rel.display,
    matched: rel.matched,
    plain: rel.plain,
    split: rel.split,
    transitions: rel.transitions,
    map: i => (i < offs.length ? base + offs[i] : base + endRel),
    mapEnd: i => (i <= 0 ? (offs.length ? base + offs[0] : base + endRel) : base + (offs[i - 1] ?? endRel - 1) + 1)
  };
}

/**
 * The data of the content of a line: the code of the statement, the text as
 * shown, the plain text, the transitions and the map of the offsets.  It
 * depends only on the content of the line, so it is kept in the cache of the
 * document: after a change the lines that were not touched are not read again.
 *
 * The places of the tokens are relative to their line: the data is bound to
 * the place of the line (`lineStart` — absolute) and to the place of the
 * content inside it.
 *
 * @param {object[]} content the tokens of the line
 * @param {Map|null} cache the cache of the document (null: no cache)
 * @param {number} lineStart the place of the line in the text (absolute)
 */
function lineData(content, cache, lineStart) {
  const base = content.length ? content[0].start : 0;
  let rel = null;
  if (cache) {
    const key = contentKey(content);
    rel = cache.get(key) || null;
    if (!rel) {
      rel = buildLineData(content, base);
      cache.set(key, rel);
    }
  } else rel = buildLineData(content, base);
  return bindLine(rel, (lineStart || 0) + base);
}

/** Reads the data of a line (the offsets are relative to the beginning). */
function buildLineData(content, base) {
  const L = renderLine(content);
  const rel = {
    code: L.code,
    display: L.display,
    offs: L.offs.map(o => o - base),
    endRel: L.endOff - base,
    matched: matchText(L.display)
  };
  rel.plain = renderPlain(content);
  rel.split = splitPlain(rel.plain);
  rel.transitions = scanTransitions(rel.code);
  return rel;
}

/**
 * The order of two elements of the document: the order of their blocks, then
 * the place inside the block.  It is the order of the execution of the
 * interpreter, and it is kept without a pass over the document.
 */
function compareOrder(a, b) {
  const ra = a && a[REL], rb = b && b[REL];
  if (!ra || !rb) return ((a && a.start) || 0) - ((b && b.start) || 0);
  if (ra.b !== rb.b) return ra.b.start - rb.b.start;
  return ra.k - rb.k;
}

/**
 * Binds the places of a diagnostic that was built elsewhere (its places are
 * the places of the document of the moment) to its block: from now on the
 * diagnostic moves with its block, like the diagnostics of the build itself.
 */
function bindDiagnostic(d, b) {
  if (!b) return d;
  const fl = firstLineOf(b) || 0;
  const rel = { ...d };
  for (const name of Object.keys(PLACES)) {
    const v = rel[name];
    if (typeof v !== 'number') continue;
    rel[name] = v - (name === 'line' || name === 'endLine' ? fl : b.start);
  }
  bindPlace(rel, b);
  return rel;
}

module.exports = { nodeKey, buildSemantic, renderLine, blockOfElement, firstLineOf, compareOrder, bindDiagnostic };
