/* Marklar Core - elementindex.js
   Dependencies: none
   The index of the elements of the document and their links. */
/**
 * Marklar Core — the index of the document.
 *
 * The document is a tree of elements: the nodes of the scenario (the
 * headings) are the tree of the scopes of visibility, the units (the
 * statements, the formulas, the cells) are the elements with the values.
 * Every unit knows its line, so a range of the text is found by a binary
 * search over the units (they are in the order of the document).
 *
 * The links between the elements are two:
 *   - the graph of the dependencies (`dependency.js`): who reads what;
 *   - the tree of the scopes: the unit belongs to a node, the variables of
 *     the node and of its parents are visible in it.
 *
 * When an element changes, the elements that depend on it are known
 * exactly: they are the readers of the keys it writes (the graph) and the
 * units of the subtree of its scope (the tree).  Nothing else is touched.
 *
 * The index follows the semantic tree: the tree tells which units left it and
 * which came into it (`update`), so the maps of the index are not built again.
 */
class DocumentIndex {
  /**
   * @param {object} ast the semantic tree (the units and the nodes)
   * @param {object} graph the graph of the dependencies
   */
  constructor(ast, graph) {
    this.ast = null;
    this.graph = graph || { reads: new Map(), writes: new Map(), readers: new Map(), writers: new Map(), dependentsOf: () => [] };
    this.units = [];
    this.nodes = [];
    this.blocks = [];
    this._byNode = new Map();        // the uid of a node -> its units
    this._byUid = new Map();         // the uid of a unit -> the unit
    this._long = [];                 // the units that cover several lines (by their first line)
    this._tables = null;             // the name of a table -> its unit (built on demand)
    this._lines = new Map();         // a block -> its first and its last line (of this text)
    this._fill(ast);
  }

  /** The index of a tree that is built from scratch. */
  _fill(ast) {
    this.ast = ast;
    this.units = (ast && ast.units) || [];
    this.nodes = (ast && ast.nodes) || [];
    this.blocks = (ast && ast.blocks) || [];
    this._byNode = new Map();
    this._byUid = new Map();
    this._long = [];
    this._tables = null;
    this._lines = new Map();
    for (const u of this.units) this._add(u);
  }

  /**
   * Follows the semantic tree: the units that left it and the units that came
   * into it are known from the change of the tree, the names that were counted
   * again too.
   */
  update(ast, graph) {
    if (graph) this.graph = graph;
    if (this.ast === ast) return;
    const ch = ast && ast.__change;
    /* the change is counted against the tree the index stands at */
    if (!ch || ch.prev !== this.ast) { this._fill(ast); return; }
    for (const u of ch.removed) this._drop(u);
    for (const u of ch.added) this._add(u);
    for (const u of ch.renumbered) {
      if (u.wasUid != null) this._byUid.delete(u.wasUid);
      this._byUid.set(u.uid, u);
    }
    for (const n of ch.nodeRenumbered) {
      const list = this._byNode.get(n.wasUid);
      if (!list) continue;
      this._byNode.delete(n.wasUid);
      const cur = this._byNode.get(n.uid);
      if (cur) for (const u of list) cur.push(u); else this._byNode.set(n.uid, list);
    }
    this.ast = ast;
    this.units = ast.units;
    this.nodes = ast.nodes;
    this.blocks = ast.blocks || [];
    this._tables = null;
    this._lines = new Map();
  }

  _add(u) {
    this._byUid.set(u.uid, u);
    if (u.node) {
      let list = this._byNode.get(u.node.uid);
      if (!list) { list = []; this._byNode.set(u.node.uid, list); }
      list.push(u);
    }
    if (u.endLine != null && u.endLine > u.line) {
      // the long units do not overlap: they are sorted by their first line
      let lo = 0, hi = this._long.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (this._long[mid].line < u.line) lo = mid + 1; else hi = mid; }
      this._long.splice(lo, 0, u);
    }
    this._tables = null;
  }

  _drop(u) {
    this._byUid.delete(u.uid);
    if (u.node) {
      const list = this._byNode.get(u.node.uid);
      if (list) { const i = list.indexOf(u); if (i >= 0) list.splice(i, 1); if (!list.length) this._byNode.delete(u.node.uid); }
    }
    if (u.endLine != null && u.endLine > u.line) {
      const i = this._long.indexOf(u);
      if (i >= 0) this._long.splice(i, 1);
    }
    this._tables = null;
  }

  /** The block that holds the place of the text (the blocks are in the order of the document). */
  blockAt(offset) {
    const bs = this.blocks;
    if (!bs.length || offset == null) return null;
    let lo = 0, hi = bs.length - 1, k = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (bs[mid].start <= offset) { k = mid; lo = mid + 1; } else hi = mid - 1; }
    if (k < 0) return null;
    const b = bs[k];
    return offset < b.end ? b : null;
  }

  /** The block of the unit (null when the unit does not lie in a block). */
  blockOf(unit) {
    if (!unit || unit.start == null) return null;
    return this.blockAt(unit.start);
  }

  /** The lines of the block (its first and its last line). */
  _lineOf(block) {
    const hit = this._lines.get(block);
    if (hit !== undefined) return hit;
    let from = null, to = null;
    const walk = n => {
      if (n.line != null) { if (from === null || n.line < from) from = n.line; if (to === null || n.line > to) to = n.line; }
      for (const c of (n.children || [])) walk(c);
    };
    walk(block);
    const out = from === null ? null : { from, to };
    this._lines.set(block, out);
    return out;
  }

  /** The units of the block (the values that lie in it). */
  unitsOfBlock(block) {
    const l = this._lineOf(block);
    if (!l) return [];
    const out = [];
    for (const u of this.unitsInLines(l.from, l.to)) {
      if (u.start == null || u.start < block.start || u.start >= block.end) continue;
      out.push(u);
    }
    return out;
  }

  /**
   * The values of the block, by kind: the chips (%expr%), the conditions (?),
   * the variables (the statements) and the tables.  The block is what the
   * editor paints - the block holds the values.
   */
  valuesOfBlock(block) {
    const out = { chips: [], conds: [], vars: [], tables: [] };
    for (const u of this.unitsOfBlock(block)) {
      if (u.kind === 'inline') out.chips.push(u);
      else if (u.kind === 'cond') out.conds.push(u);
      else if (u.kind === 'table') out.tables.push(u);
      else if (u.kind === 'assign' || u.kind === 'text' || u.kind === 'log' || u.kind === 'transition') out.vars.push(u);
    }
    return out;
  }

  /** The first unit of a line (the units are in the order of the document). */
  _lowerBound(line) {
    let lo = 0, hi = this.units.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.units[mid].line < line) lo = mid + 1; else hi = mid;
    }
    return lo;
  }

  /** The units of the lines [from, to] (the lines of the document). */
  unitsInLines(from, to) {
    const lo = this._lowerBound(from);
    const hi = this._lowerBound(to + 1);
    return this.units.slice(lo, hi);
  }

  /** The units that cover several lines and stand in the lines [from, to]. */
  longInLines(from, to) {
    const out = [];
    const long = this._long;
    let lo = 0, hi = long.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (long[mid].endLine < from) lo = mid + 1; else hi = mid; }
    for (let i = lo; i < long.length; i++) { if (long[i].line > to) break; out.push(long[i]); }
    return out;
  }

  /** The units that stand in the lines [from, to] or reach into them from above. */
  unitsTouchingLines(from, to) {
    const a = this.unitsInLines(from, to);
    const l = this.longInLines(from, to);
    if (!l.length) return a;
    const out = a.slice();
    const seen = new Set(a);
    for (const u of l) if (!seen.has(u)) { seen.add(u); out.push(u); }
    out.sort((p, q) => (p.line - q.line) || ((p.start ?? 0) - (q.start ?? 0)));
    return out;
  }

  /** The units of the subtree of a node (the node and its children). */
  unitsOfSubtree(node) {
    const out = [];
    const stack = [node];
    while (stack.length) {
      const n = stack.pop();
      for (const u of this._byNode.get(n.uid) || []) out.push(u);
      for (const c of (n.children || [])) stack.push(c);
    }
    return out;
  }

  /** The table a cell belongs to (the key of a cell: "cell:<uid of the table>!R,C"). */
  _tableOfCell(key) {
    const m = /^cell:([^!]+)!/.exec(key);
    if (!m) return null;
    if (!this._tables) {
      this._tables = new Map();
      for (const u of (this.ast && this.ast.__tableUnits) || []) if (u.table && u.table.uid) this._tables.set(u.table.uid, u);
    }
    return this._tables.get(m[1]) || null;
  }

  /**
   * What has to be recalculated after a change of the lines [from, to]:
   * the units of these lines, the units that read what they write, and the
   * units of the subtree of the scope, if the change moved the scope.
   *
   * @param {number} from the first line of the change
   * @param {number} to the last line of the change
   * @returns {{units: object[], ids: Set<string>}}
   */
  invalidate(from, to) {
    const direct = this.unitsInLines(from, to);
    const ids = new Set();
    const add = u => { if (u && !ids.has(u.uid)) { ids.add(u.uid); return true; } return false; };

    for (const u of direct) add(u);

    // the units that depend on these units: the readers of the keys they
    // write, then everything that depends on them (the graph and the tree
    // of the scopes).  The walk follows the links of the document, it does
    // not walk the document itself.
    const queue = [];
    const seenKeys = new Set();
    for (const u of direct) {
      for (const k of this.graph.writes.get(u.uid) || []) {
        if (!seenKeys.has(k)) { seenKeys.add(k); queue.push(k); }
      }
    }
    while (queue.length) {
      const k = queue.shift();
      for (const id of this.graph.readers.get(k) || []) {
        const u = this._byUid.get(id);
        const isNew = add(u);
        // a cell belongs to its table: the table is moved by the cell, and
        // everything that reads the table depends on it
        const table = this._tableOfCell(id);
        if (table) {
          add(table);
          const tk = 'table:' + table.table.uid;
          if (!seenKeys.has(tk)) { seenKeys.add(tk); queue.push(tk); }
        }
        if (!isNew) continue;
        for (const w of this.graph.writes.get(id) || []) {
          if (!seenKeys.has(w)) { seenKeys.add(w); queue.push(w); }
        }
      }
    }

    // a table: a change in any of its lines moves the table (its formulas and
    // everything that reads it)
    for (const u of this.longInLines(from, to)) if (u.kind === 'table' && u.table) add(u);

    // the scope: a changed heading moves the scope of the units under it
    // (the nodes are in the order of the document: the search is a binary one)
    {
      let lo = 0, hi = this.nodes.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (this.nodes[mid].line < from) lo = mid + 1; else hi = mid; }
      for (let i = lo; i < this.nodes.length && this.nodes[i].line <= to; i++) {
        for (const x of this.unitsOfSubtree(this.nodes[i])) add(x);
      }
    }

    return { units: direct, ids };
  }
}

module.exports = { DocumentIndex };
