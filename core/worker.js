/* Marklar Core - worker.js
   Dependencies: document, model, yjs
   Generated from the mono core bundle by tools/extract_core.py. */
/**
 * Marklar Core — background evaluation.
 *
 * The editor sends the UPDATES of its model (Yjs) and receives a serializable
 * snapshot (Document API `snapshot()`).  Running the core in a Web Worker keeps
 * typing responsive on large documents; when workers are unavailable the client
 * falls back to the main thread.
 *
 * The views
 *   A workspace is a set of views (the main editor, the body of a graph node).
 *   Every view has its own model; the document of the core holds the JOIN of
 *   the views of the current mode (the graph mode: the node views, otherwise
 *   the main view), exactly as before.  The join is built INSIDE the host from
 *   the replicas of the views: the client sends updates, never text, and never
 *   compares two texts to find the change.
 *
 * Protocol
 *   → { id, type: 'sync', mode, reset?, ranges?, views: [{ id, graph, update }] }
 *     ranges: the ranges of the text the client draws (the window); the
 *     snapshot is built for them only (see Document.snapshot).
 *   → { id, type: 'find', view, q, case, limit }   the places of a query in the text of a view
 *   → { id, type: 'graph', view }   the graph of the text of a view (the articles,
 *     their places, the comment of the geometry, the options and the links)
 *   ← { id, type: 'graphed', graph }   { len, arts: [{ level, title, start, headStart,
 *     headEnd, end, geom, geomStart, geomEnd, bodyStart, bodyEnd, hasText, options, links }] }
 *   ← { id, type: 'found', matches }   [[start, end], ...] - one pass over the items, no full string
 *   ← { id, type: 'stale', ids }      the units the core is computing now (null: all)
 *   ← { id, type: 'snapshot', snapshot }
 *   ← { id, type: 'error', message }
 */
const { createDocument } = require('./document.js');
const { Y } = require('./yjs.js');
const { sortEdits, findInText } = require('./model.js');

/** The same bytes? (the state vectors are small) */
function sameBytes(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** The changes of a view as the edits of its text before the update. */
function collectEdits(ytext, update) {
  const edits = [];
  const onDelta = (event) => {
    let pos = 0;
    for (const op of event.changes.delta) {
      if (op.retain != null) { pos += op.retain; continue; }
      if (typeof op.insert === 'string') { edits.push({ start: pos, end: pos, text: op.insert }); continue; }
      if (op.delete != null) { edits.push({ start: pos, end: pos + op.delete, text: '' }); pos += op.delete; continue; }
    }
  };
  ytext.observe(onDelta);
  try { Y.applyUpdate(ytext.doc, update); } finally { ytext.unobserve(onDelta); }
  return sortEdits(edits);
}

/**
 * The host of the core: the replicas of the views and the document of the core.
 * It is used by the worker and by the fallback on the main thread.
 */
function createHost() {
  const doc = createDocument('');
  const views = new Map();          // id -> { ydoc, ytext, graph }
  let order = [];
  let mode = 'main';
  /* The graph is the graph of the MAIN view: in the graph mode the document
     of the core is the join of the bodies of the nodes, so the main text has
     a document of its own here (its tree of the blocks and nothing else: no
     snapshot is ever built for it). */
  let mainDoc = null, mainId = null, mainStale = false;

  const joined = () => {
    const wantGraph = mode === 'graph';
    const out = [];
    for (const id of order) {
      const v = views.get(id);
      if (v && !!v.graph === wantGraph) out.push(v);
    }
    return out;
  };
  const joinText = () => joined().map(v => v.ytext.toString()).filter(Boolean).join('\n\n');

  /* The layout of the join: the place of the text of every view that is in the
     join, in the document of the core.  The join follows the views by their own
     edits: the text of the whole document is not glued again. */
  let layout = [];             // [{ view, start, len }] - the views whose text is not empty
  let layoutOk = false;

  /** Applies the updates of the views and returns the snapshot of the core.
   *  `onStale(ids)` is called before the computation with the units the core
   *  is about to recompute (the ids of the dependency graph; null - the whole
   *  document): the client paints them as stale while the core works. */
  function sync(msg, onStale) {
    const list = Array.isArray(msg.views) ? msg.views : [];
    mode = msg.mode === 'graph' ? 'graph' : 'main';
    const ids = list.map(v => String(v.id));
    order = ids;
    /* the edits of every view (the text of the view before its update), the
       length its text had, and the replicas that do not hold what the client has */
    const own = new Map(), before = new Map(), resync = new Set();
    for (const v of list) {
      const id = String(v.id);
      let view = views.get(id);
      let fresh = false;
      if (!view) {
        view = { ydoc: new Y.Doc(), ytext: null, graph: !!v.graph };
        view.ytext = view.ydoc.getText('content');
        views.set(id, view);
        fresh = true;
      } else if (view.graph !== !!v.graph) { view.graph = !!v.graph; fresh = true; }
      const len = view.ytext.length;
      const edits = v.update ? collectEdits(view.ytext, v.update) : [];
      own.set(view, edits); before.set(view, len);
      /* the replica must hold exactly what the client has: the state vectors
         are compared (they are small) */
      const diverged = !!v.sv && !sameBytes(Y.encodeStateVector(view.ydoc), v.sv);
      if (diverged) resync.add(view);
      /* the document of the main view follows its replica (the graph) */
      if (!view.graph) {
        if (!mainDoc || mainId !== id || fresh || diverged) { mainId = id; mainStale = true; }
        else if (edits.length) mainDoc.applyEdit(sortEdits(edits), { history: false });
      }
    }
    for (const id of Array.from(views.keys())) {
      if (!ids.includes(id)) {
        views.get(id).ydoc.destroy(); views.delete(id);
        if (id === mainId) { mainId = null; mainStale = true; }
      }
    }
    /* the join of this mode: the views in order, without the ones whose text is empty */
    const now = [];
    for (const id of order) {
      const v = views.get(id);
      if (v && !!v.graph === (mode === 'graph') && v.ytext.length) now.push(v);
    }
    const oldOf = new Map(layout.map((e, i) => [e.view, i]));
    /* does the layout describe the document of the core and the replicas? */
    let ok = layoutOk;
    if (ok) {
      let at = 0;
      for (const e of layout) {
        const len = views.has(e.view) ? before.get(e.view) : e.len;
        if (e.start !== at || (!resync.has(e.view) && e.len !== len)) { ok = false; break; }
        at += e.len + 2;
      }
      if (ok && (layout.length ? at - 2 : 0) !== doc.model.length) ok = false;
    }
    /* the views that stay keep their order */
    if (ok) {
      let last = -1;
      for (const v of now) {
        const i = oldOf.get(v);
        if (i == null) continue;
        if (i < last) { ok = false; break; }
        last = i;
      }
    }
    const edits = [];
    let structural = false;
    if (!ok) {
      /* the document is built again: the first sync, a layout that does not
         describe the document any more, views that have changed places */
      doc.model.replaceAll(joinText(), { track: false });
      structural = true;
    } else {
      const inNow = new Set(now);
      /* the views that are not in the join any more: a run of them goes with one separator */
      let i = 0;
      while (i < layout.length) {
        if (inNow.has(layout[i].view)) { i++; continue; }
        let j = i;
        while (j + 1 < layout.length && !inNow.has(layout[j + 1].view)) j++;
        const end = layout[j];
        const a = i > 0 ? layout[i].start - 2 : layout[i].start;
        const b = i > 0 ? end.start + end.len : (j + 1 < layout.length ? end.start + end.len + 2 : end.start + end.len);
        edits.push({ start: a, end: b, text: '' });
        structural = true;
        i = j + 1;
      }
      /* the views of the join of now: the edits of a view that stays, the text of a view that comes */
      let k = 0;
      while (k < now.length) {
        const v = now[k];
        const oi = oldOf.get(v);
        if (oi != null) {
          const e = layout[oi];
          if (resync.has(v)) edits.push({ start: e.start, end: e.start + e.len, text: v.ytext.toString() });
          else for (const x of (own.get(v) || [])) edits.push({ start: e.start + x.start, end: e.start + x.end, text: x.text });
          k++;
          continue;
        }
        let j = k;
        while (j + 1 < now.length && !oldOf.has(now[j + 1])) j++;
        const text = now.slice(k, j + 1).map(x => x.ytext.toString()).join('\n\n');
        const prev = k > 0 ? layout[oldOf.get(now[k - 1])] : null;
        const next = j + 1 < now.length ? layout[oldOf.get(now[j + 1])] : null;
        if (prev) edits.push({ start: prev.start + prev.len, end: prev.start + prev.len, text: '\n\n' + text });
        else if (next) edits.push({ start: next.start, end: next.start, text: text + '\n\n' });
        else edits.push({ start: 0, end: 0, text: text });
        structural = true;
        k = j + 1;
      }
      if (edits.length) doc.applyEdit(sortEdits(edits), { history: false });
    }
    /* the layout of the join of now */
    layout = [];
    let at = 0;
    for (const v of now) { layout.push({ view: v, start: at, len: v.ytext.length }); at += v.ytext.length + 2; }
    layoutOk = true;
    if (onStale) {
      /* the join itself has changed (a view came or left): everything is stale;
         nothing changed (the window moved, the ranges are new): nothing is;
         otherwise the units the change depends on (the dependency graph of the core) */
      if (structural) onStale(null);
      else if (!edits.length) onStale([]);
      else {
        const inv = doc.getInvalidated();
        onStale(inv ? Array.from(inv.ids) : null);
      }
    }
    /* the window of the client: the places of the ranges are the places of the
       ONE view of the join (the main editor); a join of several views has no
       window of the client - the snapshot is built for the whole text */
    const ranges = (joined().length === 1 && Array.isArray(msg.ranges) && msg.ranges.length) ? msg.ranges : null;
    return doc.snapshot({ ranges, full: !!msg.full });
  }

  /** The places of a query in the text of a view (the search of the editor):
   *  ONE pass over the items of the replica - the whole string is never built. */
  function find(msg) {
    const v = views.get(String(msg.view));
    if (!v) return { matches: [] };
    return { matches: findInText(v.ytext, msg.q, { matchCase: !!msg.case, limit: msg.limit }) };
  }

  /** The graph of the text of a view: the articles with their places, the
   *  comment of the geometry, the options and the links of the text.  The text
   *  of the view is never built for it: the tree of the blocks of the document
   *  of the main view is kept up to date by the sync. */
  function graph(msg) {
    const v = views.get(String(msg.view));
    if (!v) return { graph: { len: 0, arts: [] } };
    if (!mainDoc) { mainDoc = createDocument(''); mainStale = true; }
    if (mainId !== v.id) { mainId = v.id; mainStale = true; }
    if (mainStale) { mainDoc.model.replaceAll(v.ytext.toString(), { track: false }); mainStale = false; }
    return { graph: mainDoc.getGraph() };
  }

  /** The snapshot of the WHOLE document (the export paths read the values of
   *  every line of the file): the window of the client is not applied. */
  function full() {
    return { snapshot: doc.snapshot({ ranges: null, full: true }) };
  }

  /** The export of the document (docs/EXPORT.md) by the document the host
   *  already holds: the text is not sent to it and not parsed again. */
  function exportFiles(msg) {
    return { result: doc.exportFiles(msg.opts || {}) };
  }

  return { sync, find, graph, full, exportFiles, doc };
}

/** Installs the message handler inside a worker global scope. */
function serveWorker(scope) {
  const host = createHost();
  scope.onmessage = (e) => {
    const msg = e.data || {};
    if (msg.type === 'find') {
      try { scope.postMessage({ id: msg.id, type: 'found', matches: host.find(msg).matches }); }
      catch (err) { scope.postMessage({ id: msg.id, type: 'found', matches: [], error: String(err && err.message || err) }); }
      return;
    }
    if (msg.type === 'graph') {
      try { scope.postMessage({ id: msg.id, type: 'graphed', graph: host.graph(msg).graph }); }
      catch (err) { scope.postMessage({ id: msg.id, type: 'graphed', graph: { len: 0, arts: [] }, error: String(err && err.message || err) }); }
      return;
    }
    if (msg.type === 'full') {
      try { scope.postMessage({ id: msg.id, type: 'fulled', snapshot: host.full().snapshot }); }
      catch (err) { scope.postMessage({ id: msg.id, type: 'fulled', snapshot: null, error: String(err && err.message || err) }); }
      return;
    }
    if (msg.type === 'export') {
      try { scope.postMessage({ id: msg.id, type: 'exported', result: host.exportFiles(msg).result }); }
      catch (err) { scope.postMessage({ id: msg.id, type: 'exported', result: null, error: String(err && err.message || err) }); }
      return;
    }
    if (msg.type !== 'sync') return;
    try {
      const snapshot = host.sync(msg, ids => scope.postMessage({ id: msg.id, type: 'stale', ids }));
      scope.postMessage({ id: msg.id, type: 'snapshot', snapshot });
    } catch (err) {
      scope.postMessage({ id: msg.id, type: 'error', message: String(err && err.stack || err) });
    }
  };
}

/**
 * Client used by the editor.
 *   const core = new CoreClient({ source });   // source: text of the core bundle
 *   core.onSnapshot = snap => …;               // only the newest result is delivered
 *   core.sync({ mode, views: [{ id, graph, model }] });
 *
 * The client keeps the state vector it has sent for every view: the update it
 * sends is what the host does not have yet.
 */
class CoreClient {
  /** @param {{source?:string}} opts bundle source used to start the worker */
  constructor(opts = {}) {
    this.seq = 0;
    this.latest = 0;
    this.onSnapshot = null;
    this.onStale = null;           // (ids) => …: the units the core is computing now
    this.onFound = null;           // (matches, token) => …: the places of a query in the text of a view
    this.onGraph = null;           // (graph, token) => …: the graph of the text of a view
    this.graphSeq = 0;
    this.graphLatest = 0;
    this.findSeq = 0;
    this.findLatest = 0;
    this.onError = null;
    this.worker = null;
    this.host = null;
    this._sent = new Map();       // id -> the state vector the host has
    this._ids = '';
    this.askSeq = 0;
    this._asks = new Map();       // id -> { resolve, reject }: the questions answered once
    if (opts.source && typeof Worker !== 'undefined' && typeof Blob !== 'undefined') {
      try {
        const blob = new Blob([opts.source, '\n;MarklarCore.serveWorker(self);'], { type: 'text/javascript' });
        this.worker = new Worker(URL.createObjectURL(blob));
        this.worker.onmessage = (e) => this._receive(e.data);
        this.worker.onerror = (e) => { e.preventDefault && e.preventDefault(); this._fallback(); };
      } catch (err) { this.worker = null; }
    }
    if (!this.worker) this._fallback();
  }

  /** Sends the updates of the views to the core; older pending results are
      ignored when they arrive. */
  sync(msg) {
    const id = ++this.seq;
    this.latest = id;
    const views = (msg && msg.views) || [];
    const ids = views.map(v => String(v.id)).join('\u0001');
    const reset = ids !== this._ids;
    this._ids = ids;
    const payload = { id, type: 'sync', mode: msg && msg.mode === 'graph' ? 'graph' : 'main', reset, full: !!(msg && msg.full), ranges: (msg && Array.isArray(msg.ranges) && msg.ranges.length) ? msg.ranges : null, views: [] };
    for (const v of views) {
      const key = String(v.id);
      const since = reset ? null : this._sent.get(key);
      const update = v.model ? v.model.encodeUpdate(since || undefined) : null;
      const sv = v.model ? v.model.stateVector() : null;
      if (sv) this._sent.set(key, sv);
      payload.views.push({ id: key, graph: !!v.graph, update, sv });
    }
    this._lastMsg = msg;
    if (this.worker) { this.worker.postMessage(payload); return; }
    // main-thread fallback: compute asynchronously to keep the call cheap
    Promise.resolve().then(() => {
      if (id !== this.latest) return;
      try {
        if (!this.host) this.host = createHost();
        const snapshot = this.host.sync(payload, ids => this._receive({ id, type: 'stale', ids }));
        this._receive({ id, type: 'snapshot', snapshot });
      } catch (err) { this._receive({ id, type: 'error', message: String(err && err.stack || err) }); }
    });
  }

  /** The host lost its state: the next sync sends the whole state of every view. */
  resync() { this._sent = new Map(); this._ids = ''; }

  /** Asks the core for the places of a query in the text of a view (the search
   *  of the editor).  The host must hold the text of the model of now: when the
   *  last sync is behind, the client brings it up to date first (msg.sync - the
   *  gateway of the client; the messages are answered in order).  The answer
   *  comes to onFound(matches, token); only the newest question is answered. */
  find(msg) {
    const key = String(msg.view);
    const sv = msg.model ? msg.model.stateVector() : null;
    const sent = this._sent.get(key);
    if (sv && (!sent || !sameBytes(sv, sent)) && typeof msg.sync === 'function') msg.sync();
    const token = ++this.findSeq;
    this.findLatest = token;
    const payload = { id: token, type: 'find', view: key, q: msg.q, case: !!msg.matchCase, limit: msg.limit };
    if (this.worker) { this.worker.postMessage(payload); return token; }
    Promise.resolve().then(() => {
      if (token !== this.findLatest) return;
      try {
        if (!this.host) this.host = createHost();
        this._receive({ id: token, type: 'found', matches: this.host.find(payload).matches });
      } catch (err) { this._receive({ id: token, type: 'found', matches: [], error: String(err && err.message || err) }); }
    });
    return token;
  }

  /** Asks the core for the graph of the text of a view (the canvas of the graph
   *  mode).  The host must hold the text of the model of now: when the last
   *  sync is behind, the client brings it up to date first (msg.sync - the
   *  gateway of the client; the messages are answered in order).  The answer
   *  comes to onGraph(graph, token); only the newest question is answered. */
  graph(msg) {
    const key = String(msg.view);
    const sv = msg.model ? msg.model.stateVector() : null;
    const sent = this._sent.get(key);
    if (sv && (!sent || !sameBytes(sv, sent)) && typeof msg.sync === 'function') msg.sync();
    const token = ++this.graphSeq;
    this.graphLatest = token;
    const payload = { id: token, type: 'graph', view: key };
    if (this.worker) { this.worker.postMessage(payload); return token; }
    Promise.resolve().then(() => {
      if (token !== this.graphLatest) return;
      try {
        if (!this.host) this.host = createHost();
        this._receive({ id: token, type: 'graphed', graph: this.host.graph(payload).graph });
      } catch (err) { this._receive({ id: token, type: 'graphed', graph: { len: 0, arts: [] }, error: String(err && err.message || err) }); }
    });
    return token;
  }

  /** Asks the core a question that is answered once ('full' - the snapshot of
   *  the whole document, 'export' - the export of the document; both are export
   *  paths, never the path of an edit).  The host must hold the text of the
   *  model of now: when the last sync is behind, the client brings it up to
   *  date first (msg.sync - the gateway of the client; the messages are
   *  answered in order).  Returns the promise of the answer. */
  ask(msg) {
    const key = String(msg.view);
    const sv = msg.model ? msg.model.stateVector() : null;
    const sent = this._sent.get(key);
    if (sv && (!sent || !sameBytes(sv, sent)) && typeof msg.sync === 'function') msg.sync();
    const id = ++this.askSeq;
    const payload = { id, type: msg.type, view: key, opts: msg.opts };
    return new Promise((resolve, reject) => {
      this._asks.set(id, { resolve, reject });
      if (this.worker) { this.worker.postMessage(payload); return; }
      // main-thread fallback: compute asynchronously to keep the call cheap
      Promise.resolve().then(() => {
        const answered = payload.type === 'full' ? 'fulled' : 'exported';
        try {
          if (!this.host) this.host = createHost();
          if (payload.type === 'full') this._receive({ id, type: answered, snapshot: this.host.full().snapshot });
          else this._receive({ id, type: answered, result: this.host.exportFiles(payload).result });
        } catch (err) { this._receive({ id, type: answered, snapshot: null, result: null, error: String(err && err.message || err) }); }
      });
    });
  }

  _receive(msg) {
    if (msg.type === 'fulled' || msg.type === 'exported') {
      const w = this._asks.get(msg.id);
      if (!w) return;
      this._asks.delete(msg.id);
      if (msg.error) w.reject(new Error(msg.error));
      else w.resolve(msg.type === 'fulled' ? msg.snapshot : msg.result);
      return;
    }
    if (msg.type === 'graphed') {
      if (msg.id === this.graphLatest && this.onGraph) this.onGraph(msg.graph || { len: 0, arts: [] }, msg.id);
      return;
    }
    if (msg.type === 'found') {
      if (msg.id === this.findLatest && this.onFound) this.onFound(msg.matches || [], msg.id);
      return;
    }
    if (msg.id !== this.latest) return;           // stale
    if (msg.type === 'stale' && this.onStale) this.onStale(msg.ids);
    if (msg.type === 'snapshot' && this.onSnapshot) this.onSnapshot(msg.snapshot);
    if (msg.type === 'error' && this.onError) this.onError(msg.message);
  }

  _fallback() {
    if (this.worker) { try { this.worker.terminate(); } catch (e) { /* ignore */ } }
    this.worker = null;
    this._sent = new Map();
    this._ids = '';
    if (this._lastMsg) this.sync(this._lastMsg);
  }
}

module.exports = { serveWorker, CoreClient, createHost };
