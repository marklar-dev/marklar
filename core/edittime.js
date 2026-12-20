/* Marklar Core - edittime.js
   Dependencies: evaluator, scope, tables, dependency, diagnostics, functions, values, text, semantic
   Generated from the mono core bundle by tools/extract_core.py. */
/**
 * Marklar Core — Edit-time interpreter.
 *
 * Implements "The scope and the order of the execution → Edittime":
 *
 *   Pass 1 (top-down)
 *     1. runs imports;
 *     2. lays tables out into classes / objects;
 *     3. registers every declaration; its expression is kept unevaluated
 *        ("taken as a string") — the variable is `pending`.
 *   Pass 2 (top-down, once)
 *     executes statements in document order. When an expression reads a
 *     `pending` variable, the declaration of that variable is expanded in
 *     place ("expand all the recursions that were met"), recursively. A variable
 *     that is already being expanded contributes its current value (null → 0),
 *     which yields the spec example X = 601, Y = 1201, Z = 601.
 *   Then all table formulas and %inline% expressions are evaluated for display.
 *
 * The interpreter is INCREMENTAL: the state of the last run is kept, and a run
 * after a change works on the change of the semantic tree (`ast.__change`: the
 * units that left, the units that came, the names that were counted again, the
 * nodes, the modes).  What must be computed again is found through the graph
 * of the dependencies, which is the one registry of everything a value reads
 * and writes:
 *
 *   var:<id>      a variable                       (read and written by its writers)
 *   name:<key>    a name that was looked up        (the lookup, not only the hit:
 *                 a reader depends on the names it did NOT find either)
 *   node:<key>    a node of that id
 *   table:<uid>   a table
 *   cell:<uid>!<ref|identity>  a cell of a table
 *   cond:<uid>    the value of a condition         (the statements it governs)
 *
 * A full run (the first one, or a tree the state does not stand at) is the same
 * algorithm with "everything has come".  Nothing in it walks the document.
 *
 * What runs at edit-time (the editor simulates the first activation of every
 * node, so `.count` is 0):
 *   - nodes outside scenarios: all statements, including `?` conditionals and
 *     list items (conditions are evaluated, `? else` negates the last `?`);
 *   - scenario nodes (entry points `# -> Node`, their children and transition
 *     targets): only unconditional statements outside bullets. Bullet code and
 *     conditional blocks run only when a scenario is played (runtime);
 *   - transitions `->` and dialog log `::` are never executed at edit-time.
 *
 * Name resolution for a bare name `a.b` read at position p in node N:
 *   1. inside a table formula: the current table's cells / objects;
 *   2. a local of N or its ancestors declared before p (position-aware
 *      shadowing, spec example with "x ++" in a child node);
 *   3. the Global variable `a.b` (forward references allowed);
 *   4. a local declared later in N or its ancestors;
 *   5. structured access: `Node.x`, `Table.Obj.Prop`, `Alias.x`;
 *   otherwise "Unknown name" (warning) and null.
 */
const { evaluate } = require('./evaluator.js');
const { RuntimeState, Namespace, Variable } = require('./scope.js');
const { TableModel } = require('./tables.js');
const { DependencyGraph } = require('./dependency.js');
const { DiagnosticBag } = require('./diagnostics.js');
const { seededRandom, CONSTANTS } = require('./functions.js');
const { LSError, NULL, toNumber, toBool, format, normalize, isNull, isNumeric, isList } = require('./values.js');
const { nameKey, nodeKey } = require('./text.js');
const { bindDiagnostic, blockOfElement, compareOrder, firstLineOf } = require('./semantic.js');

const MISSING = Symbol('missing');

/* The hidden properties of the units: what the interpreter keeps with them. */
const PROBES = '__mkProbes';      // the names the unit looked up when it resolved its target
const TARGET = '__mkTarget';      // the variable the unit writes
const TNAME = '__mkTargetName';   // the spelling the unit declares in the namespace of its target
const SUID = '__mkSessionUid';    // the uid the unit had when the state was built
const RUN = '__mkRun';            // the run that resolved the unit
const DKEY = '__mkDiagKey';       // the key a diagnostic was added under
const REGUID = '__mkRegUid';       // the uid of a table the session registered its cells under

function hidden(o, name, value) {
  Object.defineProperty(o, name, { value, enumerable: false, configurable: true, writable: true });
  return o;
}

/** Is a declared before b?  b == null: the end of the document. */
function before(a, b) { return !b ? true : compareOrder(a, b) < 0; }

/** The seed of the random stream of one unit: a value does not flicker when another unit is computed. */
function hashSeed(seed, id) {
  let h = ((seed >>> 0) ^ 0x9E3779B9) >>> 0;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 0x01000193) >>> 0;
  return h >>> 0;
}

/* The names of an expression - WITHOUT computing it: the conditions of the
   scenario nodes are not executed at edit time (they run when the scenario is
   played), but the names in them must exist - otherwise the user gets no
   warning at all (the complaint of the owner, 20.11 17:40: "a non-existent
   variable coffe was not highlighted in the conditional operator"). */
function collectExprNames(n, out) {
  if (!n || typeof n !== 'object') return out;
  switch (n.type) {
    case 'name': out.push(n); return out;
    case 'list': (n.items || []).forEach(x => collectExprNames(x, out)); return out;
    case 'call': (n.args || []).forEach(x => collectExprNames(x, out)); return out;
    case 'percent': return collectExprNames(n.arg, out);
    case 'ternary':
      collectExprNames(n.cond, out);
      collectExprNames(n.then, out);
      collectExprNames(n.else, out);
      return out;
    case 'unary': return collectExprNames(n.arg, out);
    case 'binary':
      collectExprNames(n.left, out);
      collectExprNames(n.right, out);
      return out;
    case 'select': return collectExprNames(n.what, out);
    default: return out;
  }
}

/**
 * The changes of the tree between the tree of the state and `ast`: the chain
 * of the builds (every build knows the build before it).  null when the state
 * does not stand at a tree of this chain - then everything is computed again.
 */
function chainOf(ast, from) {
  const links = [];
  let p = ast;
  while (p && p !== from) {
    const ch = p.__change;
    if (!ch) return null;
    links.push(ch);
    p = ch.prev;
  }
  if (p !== from) return null;
  return links.reverse();        // the oldest change first
}

/**
 * Everything that survives between two runs: the state of the document, the
 * registries of what depends on what, and the results of the last run.
 */
class Session {
  constructor(ast) {
    this.ast = ast;
    this.state = new RuntimeState(ast);
    this.graph = new DependencyGraph();
    this.diags = new DiagnosticBag();
    this.inlines = new Map();
    this.conds = new Map();
    this.executed = new Set();
    this.units = new Set();          // the units that are in the state
    this.byId = new Map();           // the uid of a unit -> the unit
    this.nodeUnits = new Map();      // the uid of a node -> the units that stand in it
    this.nodeUid = new Map();        // node -> the uid it had when the state was built
    for (const n of ast.nodes || []) this.nodeUid.set(n, n.uid);
    this.varUnits = new Map();       // Variable -> the units that write it
    this.varsByKey = new Map();      // 'var:<id>' -> Variable
    this.tableReg = new Map();       // the key of the name of a table -> its units (document order)
    this.tableOwner = new Map();     // the key -> the unit that owns the name
    this.cells = new Map();          // the id of a cell -> { model, cell }
    this.newModels = new Set();      // the models that were built in this run
    this.imports = new Set();        // the units of the imports
    this.importPut = new Map();      // import unit -> what it has put into the state
    this.diagSlots = new Map();      // owner -> its diagnostics
    this.diagKeys = new Map();       // the key of a diagnostic -> { d, owners }
    this.blockIds = new WeakMap();   // block -> its number (the diagnostics are identified by their block)
    this.blockSeq = 0;
    this.varsCount = 0;              // the variables of the document (the snapshot does not count them again)
    this.runs = 0;
    this.host = { interp: null };    // the stable holder the closures of the table models read
  }

  /** The variable of a namespace, created when it does not exist. */
  declare(ns, name) {
    const k = nameKey(name);
    let v = ns.vars.get(k);
    if (v) return v;
    v = new Variable(ns, name);
    ns.vars.set(k, v);
    this.varsCount++;
    this.varsByKey.set('var:' + v.id, v);
    return v;
  }
  /** The variable leaves the state.  It may be told to leave twice (its namespace is gone, and it has no writer any more): only the first time counts. */
  dropVar(v) {
    if (!v) return;
    if (v.ns.vars.get(v.key) === v) v.ns.vars.delete(v.key);
    this.varUnits.delete(v);
    if (this.varsByKey.get('var:' + v.id) !== v) return;
    if (v.state !== 'builtin') this.varsCount--;
    this.varsByKey.delete('var:' + v.id);
  }
  /** The id of a variable has changed (its name, or the label of its namespace). */
  rekey(v, oldId) {
    this.varsByKey.delete('var:' + oldId);
    this.varsByKey.set('var:' + v.id, v);
  }
  /** The namespace is gone: its variables go with it. */
  dropNamespace(ns) { for (const v of [...ns.vars.values()]) this.dropVar(v); }

  /** A unit has come into the state: it stands in the scope of its node. */
  adoptNode(u) {
    if (!u.node) return;
    let ws = this.nodeUnits.get(u.node.uid);
    if (!ws) { ws = new Set(); this.nodeUnits.set(u.node.uid, ws); }
    ws.add(u);
  }
  /** A unit has left the state. */
  forgetNode(u) {
    if (!u.node) return;
    const ws = this.nodeUnits.get(u.node.uid);
    if (!ws) return;
    ws.delete(u);
    if (!ws.size) this.nodeUnits.delete(u.node.uid);
  }
  /** The uid of a node was counted again: its units follow it. */
  rekeyNode(from, to) {
    const ws = this.nodeUnits.get(from);
    if (!ws) return;
    this.nodeUnits.delete(from);
    const cur = this.nodeUnits.get(to);
    if (cur) for (const u of ws) cur.add(u); else this.nodeUnits.set(to, ws);
  }
  /** The units that stand in the subtree of a node (the node and its children). */
  unitsOfNode(node) {
    const out = [];
    const stack = [node];
    while (stack.length) {
      const n = stack.pop();
      for (const u of this.nodeUnits.get(n.uid) || []) out.push(u);
      for (const c of (n.children || [])) stack.push(c);
    }
    return out;
  }
}

/**
 * Runs the edit-time interpreter.
 * @param {object} ast semantic AST (semantic.js)
 * @param {object} [opts]
 * @param {number} [opts.seed=1] seed of random() / chance()
 * @param {(file:string)=>({state:RuntimeState}|null)} [opts.importer] loads another document
 * @param {Session} [opts.session] the state of the previous run
 * @returns {EditTimeResult}
 */
function runEditTime(ast, opts = {}) {
  return new EditTimeInterpreter(ast, opts).run();
}

/**
 * @typedef {object} EditTimeResult
 * @property {RuntimeState} state     namespaces, variables, tables, aliases
 * @property {DependencyGraph} graph
 * @property {DiagnosticBag} diagnostics evaluation diagnostics
 * @property {Map<string,{value:*,error:string|null}>} inlines  inline unit uid → result
 * @property {Map<string,boolean>} conds  conditional unit uid → result (edit-time only)
 * @property {Set<string>} executed  uids of executed statements
 * @property {number} varsCount      the variables of the document
 * @property {number} recount        the units that were computed again
 */

class EditTimeInterpreter {
  constructor(ast, opts = {}) {
    this.ast = ast;
    this.opts = opts;
    this.seed = opts.seed ?? 1;
    let s = opts.session || null;
    let links = null;
    if (s) links = chainOf(ast, s.ast);
    if (!s || !links) s = new Session(ast);
    this.session = s;
    this.state = s.state;
    this.graph = s.graph;
    this.diags = s.diags;
    this.inlines = s.inlines;
    this.conds = s.conds;
    this.executed = s.executed;
    this.frames = [];                // the stack of what is being evaluated
    this.expanding = new Set();      // the variables whose declaration is being expanded
    this.links = links;              // the changes of the tree since the state (null: everything is new)
    this.owner = null;               // the owner of the diagnostics that are raised now
    this.runId = ++s.runs;
    this.dirtyUnits = new Set();
    this.dirtyVars = new Set();
    this.dirtyCells = new Set();
    this.seeds = [];
    this.touchedTables = new Set();
    s.host.interp = this;
  }

  run() {
    const s = this.session;
    const net = this.links ? this.netChange() : null;

    /* 1. the namespaces of the nodes follow the tree */
    for (const ns of s.state.syncNodes(this.ast, net)) {
      for (const v of ns.vars.values()) this.seeds.push('var:' + v.id, 'name:' + v.key);
      s.dropNamespace(ns);
    }
    if (net) {
      /* A node that was counted again keeps its namespace and its units under
         its new uid.  A node that came or left changes what its name
         addresses: a statement that reads Node.x - or a long name that is not
         a node any more - is resolved again.  A node that moved takes its
         scope with it: what stands in it sees another chain of scopes and is
         resolved again. */
      for (const n of net.nodeRenumbered) {
        const from = s.nodeUid.get(n);
        s.nodeUid.set(n, n.uid);
        if (from == null || from === n.uid) continue;
        s.state.rekeyNode(from, n.uid);
        s.rekeyNode(from, n.uid);
      }
      for (const n of net.nodesAdded) { s.nodeUid.set(n, n.uid); if (n.key) this.seeds.push('node:' + n.key); }
      for (const n of net.nodesRemoved) { s.nodeUid.delete(n); if (n.key) this.seeds.push('node:' + n.key); }
      for (const n of net.nodesMoved) for (const u of s.unitsOfNode(n)) this.markUnit(u);
    }

    /* 2. what has left the document, what has come into it */
    if (net) {
      for (const u of net.removed) this.forgetUnit(u);
      for (const u of net.renumbered) { for (const k of this.forgetRecords(u, u[SUID])) this.seeds.push(k); this.markUnit(u); }
      for (const u of net.modeChanged) this.markUnit(u);
      for (const u of net.added) this.adoptUnit(u);
    } else {
      for (const u of this.ast.units) this.adoptUnit(u);
    }

    /* 3. the imports are run every time (the document says whether a file changed) */
    this.runImports();

    /* 4. the tables: the models of the new units and the owner of every name */
    this.runTables();

    /* 5. the declarations, and everything that depends on what has changed.
          A pass resolves the units in the order of the document; what the
          resolutions change is spread through the graph, and the units that
          became dirty are resolved again - until nothing changes any more. */
    for (let changed = true; changed;) {
      changed = this.spread();
      for (const u of [...this.dirtyUnits].sort(compareOrder)) if (this.resolveUnit(u)) changed = true;
      if (this.declareAll()) changed = true;
    }

    /* 6. pass 2: the units that are dirty, in the order of the document.  A
          unit that becomes dirty while the pass runs (a condition it reads is
          not the same any more) takes its place in the order: it has not run. */
    const ran = new Set();
    let pending = [...this.dirtyUnits].sort(compareOrder);
    for (let i = 0; i < pending.length; i++) {
      const u = pending[i];
      if (ran.has(u)) continue;
      this.spreadCells();
      const size = this.dirtyUnits.size;
      this.execUnit(u);
      ran.add(u);
      if (this.dirtyUnits.size !== size) {
        const rest = pending.slice(i + 1).filter(x => !ran.has(x));
        const have = new Set(rest);
        for (const x of this.dirtyUnits) if (!ran.has(x) && !have.has(x)) rest.push(x);
        pending = rest.sort(compareOrder);
        i = -1;
      }
    }

    /* 7. the cells that are pending */
    this.finish();

    s.ast = this.ast;
    return {
      state: this.state, graph: this.graph, diagnostics: this.diags,
      inlines: this.inlines, conds: this.conds, executed: this.executed,
      varsCount: s.varsCount,
      recount: ran.size
    };
  }

  /* ================================================================ the change of the tree */

  /** What has changed between the tree of the state and this one. */
  netChange() {
    const s = this.session;
    const net = { removed: [], added: [], renumbered: [], nodesAdded: [], nodesRemoved: [], nodesMoved: [], nodeRenumbered: [], modeChanged: [] };
    const gone = new Set(), came = new Set();
    for (const l of this.links) for (const u of l.removed) { gone.add(u); net.removed.push(u); }
    for (const l of this.links) {
      for (const u of l.added) { if (gone.has(u) || came.has(u)) continue; came.add(u); net.added.push(u); }
      for (const u of l.renumbered) {
        if (gone.has(u) || came.has(u) || !s.units.has(u) || net.renumbered.includes(u)) continue;
        hidden(u, SUID, u.wasUid != null ? u.wasUid : u.uid);
        net.renumbered.push(u);
      }
      for (const k of ['nodesAdded', 'nodesRemoved', 'nodesMoved', 'nodeRenumbered', 'modeChanged']) for (const x of l[k] || []) net[k].push(x);
    }
    return net;
  }

  /** A unit has come into the document. */
  adoptUnit(u) {
    const s = this.session;
    s.units.add(u);
    s.byId.set(u.uid, u);
    s.adoptNode(u);
    this.markUnit(u);
    if (u.kind === 'import') s.imports.add(u);
  }

  /**
   * A unit must be resolved and computed again.  What it writes may change,
   * so the readers of what it writes are told (they are found by the graph).
   */
  markUnit(u) {
    if (!this.session.units.has(u)) return false;   // a unit that has left the document is not resolved and not computed
    if (this.dirtyUnits.has(u)) return false;
    this.dirtyUnits.add(u);
    for (const w of this.session.graph.writes.get(u.uid) || []) this.seeds.push(w);
    return true;
  }

  /**
   * A cell must be computed again; what it writes may change.  A cell that was
   * marked and has been computed since is not true any more either: what it
   * read has changed after it was computed.
   */
  markCell(c) {
    const grew = !this.dirtyCells.has(c);
    this.dirtyCells.add(c);
    const cell = c.cell;
    if (cell.formula && cell.state !== 'pending') { cell.state = 'pending'; cell.value = NULL; cell.error = null; }
    for (const w of this.session.graph.writes.get('cell:' + c.model.uid + '!' + cell.ref) || []) this.seeds.push(w);
    return grew;
  }

  /** A unit has left the document: nothing of it stays in the state. */
  forgetUnit(u) {
    const s = this.session;
    if (!s.units.has(u)) return;                  // it was never in the state: nothing of it is here
    s.units.delete(u);
    this.dirtyUnits.delete(u);                    // a unit that has left the document is neither resolved nor computed
    s.byId.delete(u.uid);
    s.forgetNode(u);
    const uid = u[SUID];
    if (uid != null) s.byId.delete(uid);
    for (const k of this.forgetRecords(u, uid)) this.seeds.push(k);
    this.dropDiags(u);
    const v = u[TARGET];
    if (v) {
      const ws = s.varUnits.get(v);
      if (ws) { ws.delete(u); if (!ws.size) s.varUnits.delete(v); }
      this.seeds.push('var:' + v.id, 'name:' + v.key);
      this.dirtyVars.add(v);
    }
    if (u.kind === 'table') this.forgetTable(u);
    if (u.kind === 'import') { s.imports.delete(u); this.dropImport(u); }
  }

  /** The records of a unit (the graph, the chips, the conditions, the executed set) are dropped. */
  forgetRecords(u, uid) {
    const s = this.session;
    const written = [];
    for (const id of [u.uid, uid]) {
      if (id == null) continue;
      for (const k of s.graph.writes.get(id) || []) written.push(k);
      s.graph.forget(id);
      this.inlines.delete(id);
      this.conds.delete(id);
      this.executed.delete(id);
    }
    return written;
  }

  /* ================================================================ tables */

  buildModel(u) {
    const s = this.session;
    const t = new TableModel(u.table);
    t.unit = u;
    const host = s.host;
    t.evalFormula = (table, cell) => host.interp.evalCell(table, cell);
    // the reading of a cell is recorded as the reading of the cell: the
    // variable that reads it depends on it, not on the whole table
    t.onRead = (row, col) => { for (const k of t.cellKeys(row, col)) host.interp.read('cell:' + t.uid + '!' + k); };
    u.model = t;
    hidden(t, REGUID, t.uid);
    for (const row of t.grid) for (const c of row) s.cells.set('cell:' + t.uid + '!' + c.ref, { model: t, cell: c });
    let list = s.tableReg.get(t.key);
    if (!list) { list = []; s.tableReg.set(t.key, list); }
    let lo = 0, hi = list.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (compareOrder(list[mid], u) < 0) lo = mid + 1; else hi = mid; }
    list.splice(lo, 0, u);
    this.touchedTables.add(t.key);
    s.newModels.add(t);
    return t;
  }

  forgetTable(u) {
    const s = this.session;
    const t = u.model;
    if (!t) return;
    const list = s.tableReg.get(t.key);
    if (list) { const i = list.indexOf(u); if (i >= 0) list.splice(i, 1); if (!list.length) s.tableReg.delete(t.key); }
    this.touchedTables.add(t.key);
    this.seedTable(t);
    for (const row of t.grid) for (const c of row) {
      const id = 'cell:' + t.uid + '!' + c.ref;
      s.cells.delete(id);
      s.graph.forget(id);            // the record of the cell goes with the cell
      this.dropDiags(c.decl);
    }
  }

  /**
   * The declaration of a table was counted again (its number among the tables
   * of its name, or its name, is another one): the uid of its model is another
   * one, so everything the session registered under the old uid is registered
   * under the new one.  The readers of the old keys are told, and the cells are
   * computed again, so that they record themselves under the new uid.
   */
  rekeyModel(t) {
    const s = this.session;
    const old = t[REGUID], now = t.uid;
    if (old == null || old === now) return false;
    hidden(t, REGUID, now);
    this.seeds.push('table:' + old);
    for (const row of t.grid) for (const c of row) {
      const o = 'cell:' + old + '!' + c.ref, n = 'cell:' + now + '!' + c.ref;
      const rec = s.cells.get(o);
      if (rec) { s.cells.delete(o); s.cells.set(n, rec); }
      s.graph.forget(o);
      this.seeds.push(o);
      for (const k of t.cellKeys(c.row, c.col)) if (k !== c.ref) this.seeds.push('cell:' + old + '!' + k);
      if (rec) this.markCell(rec);
    }
    return true;
  }

  /** Everything that reads the table or one of its cells must be computed again. */
  seedTable(t) {
    this.seeds.push('table:' + t.uid, 'name:' + t.key);
    for (const row of t.grid) for (const c of row) for (const k of this.cellKeysOf(t, c)) this.seeds.push(k);
  }

  cellKeysOf(model, cell) {
    const out = [];
    for (const k of model.cellKeys(cell.row, cell.col)) {
      const key = 'cell:' + model.uid + '!' + k;
      if (!out.includes(key)) out.push(key);
    }
    return out;
  }

  runTables() {
    const s = this.session;
    for (const u of this.dirtyUnits) if (u.kind === 'table' && !u.model) this.buildModel(u);
    // a declaration that was counted again carries another uid: what was registered under the old one follows it
    for (const list of s.tableReg.values()) for (const u of list) if (u.model && this.rekeyModel(u.model)) this.markUnit(u);
    for (const key of this.touchedTables) {
      const list = s.tableReg.get(key) || [];
      // the owner of a name is the first declaration of it
      const owner = list.find(u => u.model && u.model.valid) || null;
      const prev = s.tableOwner.get(key) || null;
      if (owner === prev) continue;
      const old = s.state.tables.get(key);
      if (old && old !== (owner && owner.model)) this.seedTable(old);
      if (owner) { s.state.tables.set(key, owner.model); this.seedTable(owner.model); }
      else s.state.tables.delete(key);
      s.tableOwner.set(key, owner);
      // the rank of every declaration of the name may have changed
      for (const u of list) this.markUnit(u);
    }
    this.touchedTables.clear();
  }

  /* ================================================================ imports */

  runImports() {
    const s = this.session;
    for (const u of [...s.imports].sort(compareOrder)) {
      this.dropImport(u);
      this.dropDiags(u);
      this.owner = u;
      const frame = this.beginFrame(u.uid);
      const put = this.runImport(u);
      const f = this.endFrame();
      this.owner = null;
      s.importPut.set(u, put);
      for (const k of put.keys) this.seeds.push(k);
      s.graph.set(u.uid, f.reads, put.keys);
    }
  }

  /** Takes back what an import has put into the state. */
  dropImport(u) {
    const s = this.session, st = s.state;
    const put = s.importPut.get(u);
    if (!put) return;
    s.importPut.delete(u);
    for (const k of put.keys) this.seeds.push(k);
    if (put.aliasKey) {
      const a = st.aliases.get(put.aliasKey);
      if (a && a.unit === u) st.aliases.delete(put.aliasKey);
    }
    /* What this document wrote into what the import provides is written again:
       the file is read again and gives the variables their values again. */
    for (const v of put.vars) for (const w of s.varUnits.get(v) || []) if (w !== u) this.markUnit(w);
    if (put.ns) s.dropNamespace(put.ns);
    for (const v of put.vars) {
      if (put.ns && v.ns === put.ns) continue;          // gone with the namespace of the alias
      const ws = s.varUnits.get(v);
      if (ws) { ws.delete(u); if (!ws.size) s.varUnits.delete(v); }
      if (v.ns.vars.get(v.key) === v && !s.varUnits.has(v)) s.dropVar(v);
    }
    for (const k of put.tables) if (!s.tableReg.has(k) && st.tables.has(k)) st.tables.delete(k);
  }

  runImport(u) {
    const s = this.session, st = s.state;
    const where = { line: u.line, start: u.start, end: u.end, node: u.node.uid, lineText: u.lineText };
    const aliasKey = u.alias ? nameKey(u.alias) : null;
    const put = { aliasKey, vars: [], tables: [], keys: [], ns: null, values: new Map() };
    const unresolved = () => {
      if (aliasKey) { st.aliases.set(aliasKey, { ns: null, tables: null, unresolved: true, name: u.alias, unit: u }); put.keys.push('name:' + aliasKey); }
      return put;
    };
    if (!this.opts.importer) {
      this.emit('warning', 'import-unavailable', `Cannot import "${u.file}": project files are not available in this editor`, where);
      return unresolved();
    }
    let sub;
    try { sub = this.opts.importer(u.file); } catch (e) {
      this.emit('error', 'import', `Import of "${u.file}" failed: ${e.message}`, where);
      return unresolved();
    }
    if (!sub) { this.emit('warning', 'import-missing', `File "${u.file}" not found`, where); return unresolved(); }
    const src = sub.state;
    const obj = u.object;
    let ns = null, tables = null, own = null;
    if (!obj || nameKey(obj) === 'global') { ns = src.global; tables = src.tables; }
    else {
      const ok = nameKey(obj);
      const node = sub.ast && sub.ast.byKey.get(nodeKey(obj));
      if (node) ns = src.nsOf(node[0]);
      else if (src.tables.has(ok)) tables = new Map([[ok, src.tables.get(ok)]]);
      else {
        // a Global prefix: "Character" → Character.Name, Character.Health …
        const pre = ok + '.';
        const sel = [...src.global.vars.values()].filter(v => v.key.startsWith(pre));
        if (!sel.length) { this.emit('warning', 'import-object', `Object "${obj}" not found in "${u.file}"`, where); return unresolved(); }
        own = new Namespace('alias', u.alias || obj, null, null);
        for (const v of sel) this.provide(own, v, v.name.slice(pre.length), put, u);
      }
    }
    if (aliasKey) {
      /* The namespace of an alias is a namespace of THIS document: the
         variables of the imported document are copied into it.  A statement
         of this document writes its own variable - never a variable of the
         imported document, which belongs to another evaluation. */
      if (!own && ns) {
        own = new Namespace('alias', u.alias || obj || 'Global', null, null);
        for (const v of ns.vars.values()) if (v.state !== 'builtin') this.provide(own, v, v.name, put, u);
      }
      put.ns = own;
      if (tables && tables.size === 1 && !own) st.aliases.set(aliasKey, { ns: null, table: [...tables.values()][0], tables: null, name: u.alias, unit: u });
      else st.aliases.set(aliasKey, { ns: own, tables, name: u.alias, unit: u });
      put.keys.push('name:' + aliasKey);
      if (tables) for (const [k, t] of tables) put.keys.push('name:' + k, 'table:' + t.uid);
      return put;
    }
    // no alias: merge into Global
    if (ns) for (const v of ns.vars.values()) {
      if (v.state === 'builtin') continue;
      this.provide(st.global, v, v.name, put, u);
    }
    if (tables) for (const [k, t] of tables) if (!st.tables.has(k)) { st.tables.set(k, t); put.tables.push(k); put.keys.push('name:' + k, 'table:' + t.uid); }
    return put;
  }

  /**
   * An import gives this document a variable: the variable of the imported
   * document is copied into the namespace of this document, and the import
   * unit writes it - as a statement writes the variable it assigns.
   */
  provide(ns, from, name, put, u) {
    const s = this.session;
    const v = s.declare(ns, name);
    v.value = from.value; v.state = 'done'; v.line = from.line; v.imported = u.file;
    put.values.set(v.key, from.value);
    let ws = s.varUnits.get(v);
    if (!ws) { ws = new Set(); s.varUnits.set(v, ws); }
    ws.add(u);
    if (!put.vars.includes(v)) put.vars.push(v);
    put.keys.push('var:' + v.id, 'name:' + v.key);
    return v;
  }

  /* ================================================================ the plan */

  /**
   * What depends on the keys that have changed: the units that read them, the
   * cells that read them, the variables that are written by them.
   */
  spread() {
    const s = this.session, g = s.graph;
    let grew = false;
    while (this.seeds.length) {
      const k = this.seeds.pop();
      for (const id of g.readers.get(k) || []) {
        const u = s.byId.get(id);
        if (u) { if (this.markUnit(u)) grew = true; continue; }
        const c = s.cells.get(id);
        if (c && this.markCell(c)) grew = true;
      }
      if (k.startsWith('var:')) {
        const v = s.varsByKey.get(k);
        if (v && !this.dirtyVars.has(v)) {
          this.dirtyVars.add(v);
          grew = true;
          for (const u of s.varUnits.get(v) || []) if (this.markUnit(u)) grew = true;
        }
      }
    }
    return grew;
  }

  /**
   * A cell is a value that is kept: when something it has read changes while
   * the statements are running, the cell is not true any more and the next
   * reader computes it again.  (The statements themselves are not touched:
   * they run in the order of the document, and a statement keeps the value it
   * had when it ran.)
   */
  spreadCells() {
    const s = this.session, g = s.graph;
    while (this.seeds.length) {
      const k = this.seeds.pop();
      for (const id of g.readers.get(k) || []) {
        const c = s.cells.get(id);
        if (c) this.markCell(c);
      }
    }
  }

  /**
   * Pass 1 for one unit: the variable it writes is resolved again (the names
   * it looks up are recorded, so that a declaration of one of them later makes
   * the unit resolve again), and its diagnostics are raised again.
   */
  resolveUnit(u) {
    const s = this.session;
    if (u[RUN] === this.runId) return false;
    hidden(u, RUN, this.runId);
    if (u.kind === 'import') return false;   // the imports are run before, and keep their diagnostics
    this.dropDiags(u);
    this.owner = u;
    if (u.kind !== 'assign') {
      if (u.kind === 'table') this.execTable(u);
      this.owner = null;
      return false;
    }
    const frame = this.beginFrame(u.uid);
    const old = u[TARGET] || null;
    const v = this.writeTarget(u);
    const reads = frame.reads;
    this.endFrame();
    this.owner = null;
    hidden(u, PROBES, reads);
    if (v !== old) {
      if (old) {
        const ws = s.varUnits.get(old);
        if (ws) { ws.delete(u); if (!ws.size) s.varUnits.delete(old); }
        this.seeds.push('var:' + old.id, 'name:' + old.key);
        this.dirtyVars.add(old);
      }
      if (v) {
        let ws = s.varUnits.get(v);
        if (!ws) { ws = new Set(); s.varUnits.set(v, ws); }
        ws.add(u);
        this.seeds.push('var:' + v.id, 'name:' + v.key);
        this.dirtyVars.add(v);
      }
      hidden(u, TARGET, v);
    }
    // the unit is computed again: the value of what it writes may change, and
    // the variable is declared again from its writers
    if (v) { this.seeds.push('var:' + v.id, 'name:' + v.key); this.dirtyVars.add(v); }
    s.graph.set(u.uid, reads, v ? ['var:' + v.id, 'name:' + v.key] : []);
    return v !== old;
  }

  /** The declarations of the variables that are touched, from their writers. */
  declareAll() {
    const s = this.session;
    let changed = false;
    for (const v of [...this.dirtyVars]) {
      const ws = s.varUnits.get(v);
      if (!ws || !ws.size) {
        this.seeds.push('var:' + v.id, 'name:' + v.key);
        s.dropVar(v);
        this.dirtyVars.delete(v);
        changed = true;
        continue;
      }
      if (this.resolveDecl(v, [...ws].sort(compareOrder))) changed = true;
      for (const u of ws) if (this.markUnit(u)) changed = true;
    }
    return changed;
  }

  /**
   * The declaration of a variable from its writers, in the order of the
   * document: the state it had in pass 1, the unit that declares it, the place
   * of its first writer.  The value is forgotten: the writers are computed
   * again, and a reader that stands before the declaration expands it in place.
   */
  resolveDecl(v, list) {
    const s = this.session;
    const oldId = v.id, oldName = v.name;
    v.state = 'pending'; v.decl = null; v.first = null; v.value = NULL; v.error = null;
    for (const u of list) {
      if (v.first === null) {
        v.first = u;
        v.line = u.line;
        const name = u[TNAME];
        if (name != null) v.name = name;
      }
      if (u.kind === 'import') {
        /* an import gives the variable the value it has read from the file; a statement that declares the variable overrides it */
        if (!v.decl) {
          const put = s.importPut.get(u);
          v.state = 'done'; v.error = null;
          if (put && put.values.has(v.key)) v.value = put.values.get(v.key);
        }
        continue;
      }
      if (u.mode !== 'edit') {                       // assigned by runtime code only
        if (v.state === 'pending' && !v.decl) v.state = 'runtime';
        continue;
      }
      if (v.decl || v.state === 'builtin') continue;  // a re-assignment
      if (this.isConditional(u)) {
        if (v.state === 'pending') v.state = 'cond';
        continue;
      }
      if (v.state === 'runtime' || v.state === 'cond') v.state = 'pending';
      v.decl = u;
    }
    if (v.name !== oldName) {
      s.rekey(v, oldId);
      this.seeds.push('var:' + oldId, 'var:' + v.id, 'name:' + v.key);
      return true;
    }
    return false;
  }

  /** True when the statement depends on a `?` condition (directly or through its bullet). */
  isConditional(u) { return !!(u.cond || (u.bullet && u.bullet.cond)); }

  /**
   * Resolves the variable written by an assignment (pass 1).
   *   .x / this.x → current node;  Global.x → Global;
   *   bare x      → an existing local of the node chain, else `Node.x` when the
   *                 first segment is a node id, else Global.
   */
  writeTarget(u) {
    const { prefix, path } = u.target;
    const where = { uid: u.uid, line: u.line, start: u.start, end: u.end, node: u.node.uid, lineText: u.lineText };
    if (!path.length || path.some(x => !x)) { this.emit('error', 'syntax', `Invalid variable name "${u.target.text}"`, where); return null; }
    const key = nameKey(path.join('.'));
    const s = this.session, state = s.state;
    this.read('name:' + key);
    hidden(u, TNAME, null);
    if (!prefix && path.length === 1 && Object.prototype.hasOwnProperty.call(CONSTANTS, key)) {
      this.emit('error', 'constant', `"${path[0]}" is a constant and cannot be assigned`, where);
      return null;
    }
    if (prefix === 'this') return this.declareTarget(u, s.state.nsOf(u.node), path.join('.'));
    if (prefix === 'global') return this.declareTarget(u, s.state.global, path.join('.'));
    if (path.length > 1) {
      /* a structured name addresses the namespace it names - a table, an alias
         or a node; it is a long name of Global only when there is none.  (A
         long name that was declared while the namespace did not exist must not
         shadow the namespace that has come: it is the same name.) */
      const first = path[0], rest = path.slice(1).join('.');
      const tk = nameKey(first);
      this.read('name:' + tk);
      if (state.tables.has(tk)) {
        this.emit('error', 'read-only', `Table values are read-only: edit the table "${state.tables.get(tk).name}" instead`, where);
        return null;
      }
      const alias = state.aliases.get(tk);
      if (alias && alias.ns) return this.declareTarget(u, alias.ns, rest);
      this.read('node:' + nodeKey(first));
      const hit = this.ast.byKey.get(nodeKey(first));
      if (hit) return this.declareTarget(u, state.nsOf(hit[0]), rest);
    } else {
      /* A statement writes the variable that is visible at its place: a local
         of the chain that is written only after it is not its variable (the
         rule of the reading of a name).  Without it the target of a statement
         would depend on when it was resolved. */
      for (const ns of state.chain(u.node)) {
        const v = ns.vars.get(key);
        if (v && (v.state === 'builtin' || this.writtenBefore(v, u))) return v;
      }
    }
    if (state.global.vars.has(key)) return state.global.vars.get(key);
    return this.declareTarget(u, state.global, path.join('.'));
  }

  declareTarget(u, ns, name) {
    hidden(u, TNAME, name);
    return this.session.declare(ns, name);
  }

  /** Is the variable written by a unit that stands before `u`, or by `u` itself? */
  writtenBefore(v, u) {
    for (const w of this.session.varUnits.get(v) || []) if (w === u || compareOrder(w, u) < 0) return true;
    return false;
  }

  /* ================================================================ pass 2 */

  execUnit(u) {
    const s = this.session;
    if (u[RUN] !== this.runId) this.dropDiags(u);
    this.session.byId.set(u.uid, u);          // the unit may have been counted again: the registry follows its name
    if (u.kind === 'assign') { this.executed.delete(u.uid); if (u[SUID] != null) this.executed.delete(u[SUID]); }
    if (u.mode === 'display') { this.evalInline(u); return; }
    if (u.mode === 'runtime') { this.checkUnitNames(u); return; }
    if (u.mode !== 'edit') return;
    if (u.kind === 'cond') { this.execCond(u); return; }
    if (u.kind === 'assign') { this.execAssign(u); return; }
    if (u.kind === 'table') this.execTable(u);
  }

  /** A table unit: the diagnostics of a declaration that does not own its name. */
  execTable(u) {
    const s = this.session, t = u.model;
    if (!t || !t.valid) return;
    if (s.tableOwner.get(t.key) === u) return;
    this.owner = u;
    this.emit('warning', 'duplicate-table', `Table "${t.name}" is declared more than once; the first declaration is used`, { uid: u.uid, line: u.line, start: u.start, end: u.start + 1, node: u.node.uid });
    this.owner = null;
  }

  /** The context of the evaluation of a unit. */
  ctxOf(u, base, extra) {
    return { uid: u.uid, node: u.node, at: u, base, line: u.line, lineText: u.lineText, ...extra };
  }

  /** Value of a conditional unit (edit-time). */
  condValue(c) {
    if (!c) return true;
    this.read('cond:' + c.uid);
    if (c.form === 'else') return c.ifUnit ? !this.condValue(c.ifUnit) : true;
    return this.conds.get(c.uid) ?? false;
  }
  /** True when the statement's condition and bullet condition hold. */
  isActive(u) {
    if (u.cond && !this.condValue(u.cond)) return false;
    if (u.bullet && u.bullet.cond && !this.condValue(u.bullet.cond)) return false;
    return true;
  }

  execCond(u) {
    this.owner = u;
    const frame = this.beginFrame(u.uid);
    const was = this.conds.get(u.uid);
    let now;
    if (u.form === 'if') {
      now = false;
      if (u.expr && this.isActive(u)) {
        const res = this.evalIn(frame, u.expr, this.ctxOf(u, u.exprStart ?? u.start));
        now = res.ok ? toBool(res.value) : false;
        if (res.ok) u.value = res.value;
      }
    } else now = this.condValue(u);
    this.conds.set(u.uid, now);
    const f = this.endFrame();
    this.owner = null;
    const s = this.session, key = 'cond:' + u.uid;
    s.graph.set(u.uid, f.reads, [key]);
    /* A condition is a value like any other: what it governs has read it, and
       is not true any more when it is not the same.  (What it governs stands
       after it in the document, so it is computed at its place.) */
    if (now !== was) for (const id of s.graph.readers.get(key) || []) { const w = s.byId.get(id); if (w) this.markUnit(w); }
  }

  execAssign(u) {
    const v = u[TARGET];
    if (!v) return;
    this.owner = u;
    const ctx = this.ctxOf(u, u.exprStart ?? u.start);
    const frame = this.beginFrame(u.uid);
    /* The condition is read in the frame of the statement: what it reads is
       recorded, so that a condition that changes takes the statement with it. */
    if (!this.isActive(u)) {
      const f = this.endFrame();
      this.record(u, f, v);
      this.owner = null;
      return;
    }
    this.executed.add(u.uid);
    let value, error = null;
    // while its own declaration runs, a pending variable counts as "being expanded":
    // a reference back to it (X = Y + 1, Y = … + X) uses the current value
    const own = v.state === 'pending' && v.decl === u && !this.expanding.has(v);
    if (own) this.expanding.add(v);
    try {
      value = this.computeAssign(u, v, ctx, true);
    } catch (e) {
      error = e;
    } finally {
      if (own) this.expanding.delete(v);
    }
    const f = this.endFrame();
    this.record(u, f, v);
    if (error) {
      this.report(error, ctx);
      v.value = NULL; v.error = error.message; v.state = 'done';
      u.value = NULL; u.error = error.message;
      this.written(v);
      this.owner = null;
      return;
    }
    v.value = value; v.error = null; v.state = 'done';
    u.value = value;
    this.written(v);
    this.owner = null;
  }

  /** The value of a variable has changed: what keeps a value and has read it is not true any more. */
  written(v) { this.seeds.push('var:' + v.id, 'name:' + v.key); }

  /** The record of a unit in the graph: what it looked up and read, what it writes. */
  record(u, frame, v) {
    const reads = new Set(u[PROBES] || []);
    for (const k of frame.reads) reads.add(k);
    const writes = [];
    if (v) writes.push('var:' + v.id, 'name:' + v.key);
    this.session.graph.set(u.uid, reads, writes);
  }

  /**
   * Computes the new value of an assignment.
   * @param {boolean} current use the current value for compound operators
   */
  computeAssign(u, v, ctx, current) {
    // the compound operators read the current value of the variable: the
    // dependency is recorded, so that a change of the variable moves this unit
    if (u.op !== '=') this.read('var:' + v.id);
    const cur = current ? this.valueAt(v, ctx) : NULL;
    switch (u.op) {
      case '=': return this.eval(u.expr, ctx);
      case '+=': return add(cur, this.eval(u.expr, ctx));
      case '-=': return normalize(toNumber(cur) - toNumber(this.eval(u.expr, ctx)));
      case '++': return normalize(toNumber(cur) + 1);
      case '--': return normalize(toNumber(cur) - 1);
      default: throw new LSError(`Unknown assignment operator "${u.op}"`, { code: 'internal' });
    }
  }

  /** %inline% chips: evaluated at their position, errors are shown on the chip. */
  evalInline(u) {
    this.owner = u;
    this.inlines.set(u.uid, { value: NULL, error: null });
    if (!u.expr) { this.inlines.set(u.uid, { value: NULL, error: 'Syntax error' }); this.owner = null; return; }
    const base = u.start + 1 + (u.isExpr ? 1 : 0);
    const frame = this.beginFrame(u.uid);
    const res = this.evalIn(frame, u.expr, this.ctxOf(u, base, { quiet: true }));
    const f = this.endFrame();
    this.owner = null;
    this.session.graph.set(u.uid, f.reads, []);
    this.inlines.set(u.uid, res.ok ? { value: res.value, error: null } : { value: NULL, error: res.error.message });
  }

  /** Evaluates an expression in the frame of its unit, reporting the error on it. */
  evalIn(frame, expr, ctx) {
    try { return { ok: true, value: this.eval(expr, ctx) }; }
    catch (e) { this.report(e, ctx, ctx.quiet ? 'warning' : 'error'); return { ok: false, error: e }; }
  }

  /** After pass 2: every cell that is pending is computed. */
  finish() {
    const s = this.session;
    this.spreadCells();
    const models = new Set(s.newModels);
    for (const c of this.dirtyCells) models.add(c.model);
    for (const m of models) {
      for (const cell of m.formulaCells()) {
        try { m.cellValue(cell.row, cell.col); } catch (e) { /* stored on the cell and reported by evalCell */ }
      }
    }
    s.newModels.clear();
    // a variable that was declared but never computed is 'done' as well
    for (const v of this.dirtyVars) if (s.varsByKey.get('var:' + v.id) === v && v.state === 'pending') v.state = 'done';
  }

  /* ================================================================ evaluation */

  beginFrame(id) {
    const f = { id, reads: new Set(), rnd: null };
    this.frames.push(f);
    return f;
  }
  endFrame() { return this.frames.pop(); }

  /** Evaluates an AST in a context {node, at, base, table?, row?}. */
  eval(ast, ctx) {
    if (!ast) throw new LSError('Invalid expression', { code: 'syntax' });
    const self = this;
    const own = this.frames.length ? null : this.beginFrame('eval');
    try {
      return evaluate(ast, {
        name: n => self.resolveName(n, ctx),
        cell: n => self.resolveCell(n, ctx),
        range: n => self.resolveRange(n, ctx),
        select: (n, evalKey) => self.resolveSelect(n, ctx, evalKey),
        random: () => self.randomOf(self.frames[self.frames.length - 1])
      });
    } finally {
      if (own) this.endFrame();
    }
  }

  randomOf(frame) {
    if (!frame) return 0;
    if (!frame.rnd) frame.rnd = seededRandom(hashSeed(this.seed, frame.id));
    return frame.rnd();
  }

  /** Formula hook of TableModel. */
  evalCell(table, cell) {
    const d = cell.decl;
    const unit = table.unit;
    const ctx = { uid: unit ? unit.uid : null, node: table.node, at: unit || null, base: d.exprStart ?? d.start, line: d.line, lineText: d.lineText || '', table, row: cell.row, final: true };
    const id = 'cell:' + table.uid + '!' + cell.ref;
    // the cell is written under both of its names: by its place (A2) and by
    // its identity (idRow.idHeader) - so that a reader finds it either way
    const keys = this.cellKeysOf(table, cell);
    for (const key of keys) this.read(key);
    const prevOwner = this.owner;
    this.dropDiags(d);              // the diagnostics of a cell that is computed again go
    this.owner = d;                 // the diagnostics of a cell belong to the cell
    const frame = this.beginFrame(id);
    try {
      if (!d.expr) throw new LSError('Invalid formula', { code: 'syntax' });
      return this.eval(d.expr, ctx);
    } catch (e) {
      // report at the cell, then fail the reader with a fresh error positioned at its reference
      this.report(e, ctx);
      throw new LSError(`Error in cell ${table.valid ? table.name + '.' : ''}${cell.ref}: ${e.message}`, { code: 'ref-error' });
    } finally {
      const f = this.endFrame();
      this.owner = prevOwner;
      this.session.graph.set(id, f.reads, keys);
    }
  }

  /** Records a read in the current dependency frame. */
  read(key) { const f = this.frames[this.frames.length - 1]; if (f) f.reads.add(key); }

  /** Reads a variable: the value it has at the place of the reader. */
  readVar(v, ctx) {
    this.read('var:' + v.id);
    return this.valueAt(v, ctx);
  }

  /**
   * The value a variable has at the place of the reader: what the last writer
   * that stands before the reader has written.  A statement keeps the value it
   * had when it ran - what a writer after it has written is not its value - so
   * that a statement that is computed again sees what it saw the first time.
   * (A cell is computed after the statements have run and reads the value of
   * the variable itself.)
   */
  valueAt(v, ctx) {
    if (v.state === 'builtin') return v.value;
    if (ctx && ctx.final) return v.value;
    const w = this.writerBefore(v, (ctx && ctx.at) || null);
    if (w) {
      if (w.kind === 'import') {
        const put = this.session.importPut.get(w);
        if (put && put.values.has(v.key)) return put.values.get(v.key);
      } else if (w.value !== undefined) return w.value;
    }
    /* nothing stands before the reader: the declaration is expanded in place
       (a reader that stands before the declaration always expands it - the
       value it sees does not depend on what has been computed before) */
    if (this.expanding.has(v)) {
      this.emit('info', 'cycle', `Circular reference: "${v.name}" uses its own value (taken as ${format(v.value) || 'null'})`, this.where(ctx));
      return v.value;
    }
    const u = v.decl;
    if (!u) return v.value;
    this.expanding.add(v);
    try {
      const dctx = this.ctxOf(u, u.exprStart ?? u.start);
      return this.computeAssign(u, v, dctx, false);
    } catch (e) {
      throw new LSError(`"${v.name}" cannot be computed: ${e.message}`, { code: 'dependency' });
    } finally {
      this.expanding.delete(v);
    }
  }

  /**
   * The writer whose value a reader sees: the last statement that writes the
   * variable and stands before the reader (a statement that does not run
   * writes nothing, a statement of the runtime does not write at edit time).
   */
  writerBefore(v, at) {
    let best = null;
    for (const w of this.session.varUnits.get(v) || []) {
      if (w === at || (at && !before(w, at))) continue;
      if (w.kind !== 'import') {
        if (w.mode !== 'edit') continue;
        if (!this.runs(w)) continue;
      }
      if (!best || compareOrder(best, w) < 0) best = w;
    }
    return best;
  }

  /** Does the statement run?  (The conditions are not recorded: what reads a variable depends on the variable, not on the conditions of its writers.) */
  runs(w) {
    if (!w.cond && !(w.bullet && w.bullet.cond)) return true;
    const value = c => { if (!c) return true; if (c.form === 'else') return c.ifUnit ? !value(c.ifUnit) : true; return this.conds.get(c.uid) ?? false; };
    if (w.cond && !value(w.cond)) return false;
    if (w.bullet && w.bullet.cond && !value(w.bullet.cond)) return false;
    return true;
  }

  /** Is the name resolvable?  The lookup is the same as in resolveName, but the
   *  variable is NOT read (the conditions of the scenario nodes are not
   *  executed at edit time - only the resolvability of their names is checked). */
  nameResolvable(n, ctx) {
    const path = n.path;
    if (!n.prefix && path.length === 1) {
      const k = path[0].toLowerCase();
      if (Object.prototype.hasOwnProperty.call(CONSTANTS, k)) return true;
    }
    const key = nameKey(path.join('.'));
    const st = this.state;
    if (n.prefix === 'global') {
      this.read('name:' + key);
      if (st.global.vars.get(key)) return true;
      return this.structured(path, ctx) !== MISSING;
    }
    if (n.prefix === 'this') {
      if (ctx.table) return true;
      for (const ns of st.chain(ctx.node)) { this.read('name:' + key); if (ns.vars.get(key)) return true; }
      this.read('name:' + key);
      if (st.global.vars.get(key)) return true;
      return false;
    }
    if (ctx.table) return true;
    if (path.length > 1 && this.structured(path, ctx) !== MISSING) return true;
    for (const ns of st.chain(ctx.node)) { this.read('name:' + key); if (ns.vars.get(key)) return true; }
    this.read('name:' + key);
    if (st.global.vars.get(key)) return true;
    return this.structured(path, ctx) !== MISSING;
  }

  /**
   * The names of the conditions of the scenario nodes are checked for
   * resolvability: the condition itself is NOT computed (it runs in the
   * runtime), but a name that does not exist in the document is reported -
   * the user sees the warning and the word is underlined (the complaint of
   * the owner, 20.11 17:40).
   */
  checkUnitNames(u) {
    if (u.kind !== 'cond' && u.kind !== 'bullet' && !u.cond) return;
    if (!u.node || !u.node.scenario) return;
    const ctx = this.ctxOf(u, u.exprStart ?? u.start);
    const names = [];
    if (u.kind === 'cond') collectExprNames(u.expr, names);
    else if (u.cond) collectExprNames(u.cond.expr, names);
    this.owner = u;
    const frame = this.beginFrame(u.uid);
    for (const n of names) {
      if (!this.nameResolvable(n, ctx)) this.unknown(n, ctx);
    }
    const f = this.endFrame();
    this.owner = null;
    this.session.graph.set(u.uid, f.reads, []);
  }

  /** Resolves a name node (see the module comment for the order). */
  resolveName(n, ctx) {
    const path = n.path;
    const key = nameKey(path.join('.'));
    const st = this.state;

    if (n.prefix === 'global') {
      this.read('name:' + key);
      const v = st.global.vars.get(key);
      if (v) return this.readVar(v, ctx);
      const r = this.structured(path, ctx);
      if (r !== MISSING) return r;
      return this.unknown(n, ctx);
    }

    if (n.prefix === 'this') {
      if (ctx.table) return this.tableThis(path, ctx, n);
      const chain = st.chain(ctx.node);
      for (const ns of chain) { this.read('name:' + key); const v = ns.vars.get(key); if (v) return this.readVar(v, ctx); }
      if (!chain.length) { this.read('name:' + key); const v = st.global.vars.get(key); if (v) return this.readVar(v, ctx); }
      return this.unknown(n, ctx);
    }

    // inside a table formula: the cells of the table come first, then the
    // variables of the document. The data of the table is reached by the name
    // of the table (Table.Object.Property) — a bare name is a variable.
    if (ctx.table) {
      const t = ctx.table;
      if (n.cellLike) { this.read('cell:' + t.uid + '!' + path[0].toUpperCase()); return t.refValue(path[0]); }
      if (path.length > 1 && t.hasObject(path[0])) return t.access(path);
      if (path.length > 1 && t.valid && nameKey(path[0]) === t.key) return t.access(path.slice(1));
    }

    /* a structured name addresses the namespace it names - an alias, a node
       or a table; it is a long name of Global only when there is none. */
    if (path.length > 1) {
      const r = this.structured(path, ctx);
      if (r !== MISSING) return r;
    }

    let later = null;
    for (const ns of st.chain(ctx.node)) {
      this.read('name:' + key);
      const v = ns.vars.get(key);
      if (!v) continue;
      if ((v.first && before(v.first, ctx.at)) || v.state === 'builtin') return this.readVar(v, ctx);
      if (!later) later = v;
    }
    this.read('name:' + key);
    const g = st.global.vars.get(key);
    if (g) return this.readVar(g, ctx);
    if (later) return this.readVar(later, ctx);

    const r = this.structured(path, ctx);
    if (r !== MISSING) return r;
    if (n.cellLike) throw new LSError(`Cell references like ${path[0]} work inside tables; use TableName.${path[0]} outside`, { code: 'ref' });
    return this.unknown(n, ctx);
  }

  /** Node.x, Table.Obj.Prop, Alias.x */
  structured(path, ctx) {
    const st = this.state;
    const first = nameKey(path[0]);
    const rest = path.slice(1);
    this.read('name:' + first);
    const alias = st.aliases.get(first);
    if (alias) {
      if (alias.unresolved) return NULL;
      if (alias.table) return alias.table.access(rest);
      if (rest.length && alias.ns) {
        this.read('name:' + nameKey(rest.join('.')));
        const v = alias.ns.vars.get(nameKey(rest.join('.')));
        if (v) return this.readVar(v, ctx);
      }
      if (rest.length && alias.tables && alias.tables.has(nameKey(rest[0]))) return alias.tables.get(nameKey(rest[0])).access(rest.slice(1));
      throw new LSError(`"${path.join('.')}" not found in import ${alias.name}`, { code: 'unknown-name' });
    }
    if (rest.length) {
      this.read('node:' + nodeKey(path[0]));
      const hit = this.ast.byKey.get(nodeKey(path[0]));
      if (hit) {
        const k = nameKey(rest.join('.'));
        this.read('name:' + k);
        const v = st.nsOf(hit[0]).vars.get(k);
        if (v) return this.readVar(v, ctx);
      }
    }
    const t = st.tables.get(first);
    // the table is read and the cell of it: the value of the cell is what is
    // really needed, and the cell keeps its identity when the table moves
    if (t) { this.read('table:' + t.uid); return t.access(rest); }
    return MISSING;
  }

  /** this.Prop / this.A / this.x inside a table formula. */
  tableThis(path, ctx, n) {
    const t = ctx.table;
    if (path.length === 1) {
      const col = t.colOf(path[0]);
      if (col >= 0) return t.cellValue(ctx.row, col);
    }
    throw new LSError(`Unknown property "this.${path.join('.')}" in table ${t.label}`, { code: 'unknown-name', start: n.start, end: n.end });
  }

  resolveCell(n, ctx) {
    if (!ctx.table) throw new LSError(`Cell references like ${n.ref} work inside tables; use TableName.${n.ref.replace(/\$/g, '')} outside`, { code: 'ref' });
    this.read('cell:' + ctx.table.uid + '!' + n.ref.replace(/\$/g, ''));
    return ctx.table.cellValue(n.row, n.col);
  }

  resolveRange(n, ctx) {
    if (!ctx.table) throw new LSError('Ranges like A1:B5 work inside tables', { code: 'ref' });
    return ctx.table.rangeValues(n.from, n.to);
  }

  /** Base.[keys].Member and Base.[From:To] */
  resolveSelect(n, ctx, evalKey) {
    const base = n.base;
    const member = n.member ? n.member.join('.') : null;
    const slice = n.keys.length === 1 && n.keys[0].type === 'nameRange' ? n.keys[0] : null;
    if (base.type !== 'name') throw new LSError('Selectors apply to tables and table objects', { code: 'selector' });
    const path = base.path;
    const isThis = (base.prefix === null && path.length === 1 && nameKey(path[0]) === 'this');
    // this.[A:B] inside a table
    if (isThis) {
      if (!ctx.table) throw new LSError('"this.[…]" works inside tables', { code: 'selector' });
      if (!slice) throw new LSError('Use this.[From:To] to select a range of properties', { code: 'selector' });
      return ctx.table.slice(ctx.row, slice.from, slice.to);
    }
    const ref = this.tableRef(base, ctx);
    if (!ref) throw new LSError(`"${path.join('.')}" is not a table or a table object`, { code: 'selector', start: base.start, end: base.end });
    const { table, rows } = ref;
    if (rows) {
      if (!slice) throw new LSError('Use Object.[From:To] to select a range of properties', { code: 'selector' });
      const lists = rows.map(r => table.slice(r, slice.from, slice.to));
      return lists.length === 1 ? lists[0] : lists;
    }
    if (slice) throw new LSError('A property range needs an object: Table.Object.[From:To]', { code: 'selector' });
    return table.selectRows(n.keys.map(evalKey), member);
  }

  /** Resolves a selector base to a table, or to rows of a table. */
  tableRef(base, ctx) {
    const path = base.path;
    const st = this.state;
    const tableOf = k => {
      const a = st.aliases.get(k);
      if (a && a.table) return a.table;
      return st.tables.get(k) || null;
    };
    if (ctx.table) {
      const t = ctx.table;
      if (path.length === 1 && t.hasObject(path[0])) return { table: t, rows: t.rowsOf(path[0]) };
      if (path.length === 1 && t.valid && nameKey(path[0]) === t.key) return { table: t, rows: null };
    }
    const t = tableOf(nameKey(path[0]));
    if (t) {
      if (path.length === 1) return { table: t, rows: null };
      if (path.length === 2 && t.hasObject(path[1])) return { table: t, rows: t.rowsOf(path[1]) };
    }
    return null;
  }

  /* ================================================================ diagnostics */

  /**
   * Raises a diagnostic for the owner of what is being evaluated.  The
   * diagnostic is bound to the block of its owner (it moves with the block),
   * and it is kept with the owner: when the owner is computed again its
   * diagnostics go and the new ones come.
   */
  emit(severity, code, message, where) {
    const s = this.session;
    const plain = {
      severity, code, message,
      uid: where.uid ?? null,
      start: where.start ?? null,
      end: where.end ?? null,
      line: where.line ?? null,
      column: null,
      lineText: where.lineText ?? '',
      node: where.node ?? null
    };
    const owner = this.owner;
    if (owner == null) { this.diags.push(plain); return plain; }
    /* The identity of a diagnostic is its place INSIDE its block: the block
       moves with the text above it, the diagnostic moves with the block, and
       two owners that raise the same diagnostic on the same block share one. */
    const b = blockOfElement(owner);
    let key = code + '|' + message + '|';
    if (b) {
      let id = s.blockIds.get(b);
      if (!id) { id = ++s.blockSeq; s.blockIds.set(b, id); }
      const fl = firstLineOf(b) || 0;
      key += id + '|' + (plain.start == null ? '' : plain.start - b.start) + '|' + (plain.line == null ? '' : plain.line - fl);
    } else key += plain.start + '|' + plain.line;
    let rec = s.diagKeys.get(key);
    if (!rec) {
      const d = bindDiagnostic(plain, b);
      hidden(d, DKEY, key);
      rec = { d, owners: new Set() };
      s.diagKeys.set(key, rec);
      s.diags.put(d);
    }
    rec.owners.add(owner);
    let slot = s.diagSlots.get(owner);
    if (!slot) { slot = []; s.diagSlots.set(owner, slot); }
    slot.push(rec.d);
    return rec.d;
  }

  /** The diagnostics of an owner are not true any more. */
  dropDiags(owner) {
    const s = this.session;
    const slot = s.diagSlots.get(owner);
    if (!slot) return;
    s.diagSlots.delete(owner);
    for (const d of slot) {
      const key = d[DKEY];
      const rec = s.diagKeys.get(key);
      if (!rec) continue;
      rec.owners.delete(owner);
      if (!rec.owners.size) { s.diagKeys.delete(key); s.diags.drop(rec.d); }
    }
  }

  unknown(n, ctx) {
    const name = (n.prefix === 'this' ? 'this.' : n.prefix === 'global' ? 'Global.' : '') + n.path.join('.');
    this.emit('warning', 'unknown-name', `Unknown name "${name}" (taken as null)`, { ...this.where(ctx), start: ctx.base + n.start, end: ctx.base + n.end });
    return NULL;
  }

  where(ctx) {
    return { uid: ctx.uid ?? null, line: ctx.line ?? null, lineText: ctx.lineText || '', node: ctx.node ? ctx.node.uid : null, start: ctx.base ?? null, end: ctx.base ?? null };
  }

  report(e, ctx, severity = 'error') {
    if (e.reported) return;
    const start = ctx.base + (e.start ?? 0), end = ctx.base + (e.end ?? (e.start ?? 0) + 1);
    this.emit(severity, e.code || 'eval', e.message, { ...this.where(ctx), start, end });
    e.reported = true;
  }
}

/* ------------------------------------------------------------------ helpers */

/** "+=": numeric addition, or text concatenation for strings. */
function add(a, b) {
  if (isNull(a) && isNull(b)) return NULL;
  if ((isNumeric(a) || isNull(a)) && (isNumeric(b) || isNull(b)) && !isList(a) && !isList(b)) return normalize(toNumber(a) + toNumber(b));
  if (isList(a)) return a.concat(isList(b) ? b : [b]);
  return format(a) + format(b);
}

module.exports = { runEditTime, EditTimeInterpreter, Session };
