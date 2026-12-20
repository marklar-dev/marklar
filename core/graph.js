/* Marklar Core - graph.js
   Dependencies: text, transitions, cst

   The graph of the document: the articles (a heading and the text under it),
   their places in the text, the comment of the geometry of a node, the options
   (the bullets of the text of an article) and the links of the text of an
   article (the transitions and the links to the nodes).

   The structure of the document is the core's: the headings are the blocks of
   the CST (a line inside a fence, a quote or a list is not a heading).  The
   canvas draws the nodes of the graph from this model and reads the body of a
   node it shows from the model by its place - the text of the whole document is
   never built for the graph. */
const { nodeKey } = require('./text.js');
const { scanTransitions } = require('./transitions.js');
const { inlineTokens } = require('./cst.js');

/* The geometry of a node: the comment under its heading (the spec of the graph,
   3.4): <!-- graph: x,y,w,h --> and the height of the block of the options as
   the fifth number when the user has changed it. */
const GEOM_RE = /^<!--\s*graph:\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*(\d+)\s*)?-->\s*$/;
const BULLET_RE = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
/* the line that ends the body of an option: a condition, the next bullet, a heading */
const OPT_STOP_RE = /^\s*\?|^\s*([-*+]|\d{1,9}[.)])\s|^\s*#{1,6}\s/;
const SETEXT_RE = /^ {0,3}(={3,}|-{3,})[ \t]*$/;
const ATX_RE = /^ {0,3}#{1,6}(?:[ \t]+(.*))?$/;

/** The line without the comments (the transitions and the links are scanned in
 *  the plain text, as the editor does). */
function plain(line) { return String(line == null ? '' : line).replace(/<!--[\s\S]*?-->/g, ''); }

/** The links of a line: the inline parser of the core is the one rule of the
 *  Markdown (escapes and balanced parentheses in an address are read there,
 *  not by a second regex). */
function textLinksOf(text) {
  const out = [];
  const walk = toks => {
    for (const t of toks) {
      if (!t) continue;
      if (t.type === 'inline' && t.kind === 'link' && t.href != null) out.push(t.href);
      else if (t.kind === 'wiki') {
        const m = /^\[\[([^\]|]+)(?:\|[^\]]*)?\]\]$/.exec(t.text || '');
        if (m) out.push(m[1]);
      }
      if (t.children) walk(t.children);
    }
  };
  walk(inlineTokens(text, 0, { comments: false }));
  return out;
}

/** The options of an article: the bullets of its text, with the lines of their
 *  body (the bullet and the lines under it, up to the next bullet). */
function optionsOf(lines) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = String(lines[i]).match(BULLET_RE);
    if (!m) continue;
    out.push({ line: i, from: i, to: lines.length, indent: m[1], marker: m[2], text: plain(m[3]).trim() });
  }
  for (const b of out) {
    for (let k = b.line + 1; k < lines.length; k++) {
      if (OPT_STOP_RE.test(String(lines[k]))) { b.to = k; break; }
    }
  }
  return out;
}

/** The links of the text of an article: the transitions (a plain arrow is
 *  solid, a ternary one is dashed) and the links to the nodes of the document
 *  (an anchor, a heading, a wiki link - the dotted lines of the hierarchy).
 *  The target is a KEY; the node it points to is the business of the canvas. */
function linksOf(lines, options) {
  const out = [];
  const optAt = line => {
    for (let k = 0; k < options.length; k++) if (line >= options[k].from && line < options[k].to) return k;
    return null;
  };
  for (let i = 0; i < lines.length; i++) {
    const text = plain(lines[i]);
    const opt = optAt(i);
    for (const t of scanTransitions(text)) {
      for (const tg of t.targets) {
        if (!tg.key) continue;
        out.push({ style: t.ternary ? 'dash' : 'solid', key: tg.key, line: i, opt });
      }
    }
    for (const link of textLinksOf(text)) {
      const raw = String(link || '').trim();
      if (!raw || raw.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(raw)) continue;
      let anchor = raw.replace(/^#/, '');
      try { anchor = decodeURIComponent(anchor); } catch (e) { /* as it is */ }
      const key = nodeKey(anchor);
      if (!key) continue;
      out.push({ style: 'dot', key, line: i, opt });
    }
  }
  return out;
}

const NL = String.fromCharCode(10);

/** The end of a line WITHOUT its line break (lineEnd counts the terminator). */
function lineStop(m, i) {
  const e = m.lineEnd(i);
  return (e > 0 && m.read(e - 1, e) === NL) ? e - 1 : e;
}

/** The text without the empty lines around it: the range [s, e) of raw. */
function trimmed(raw) {
  let s = 0, e = raw.length;
  while (s < e) {
    const nl = raw.indexOf(NL, s);
    const le = nl < 0 ? e : nl;
    if (raw.slice(s, le).trim() !== '') break;
    s = nl < 0 ? e : nl + 1;
  }
  while (e > s) {
    const ls = raw.lastIndexOf(NL, e - 1) + 1;
    if (raw.slice(ls, e).trim() !== '') break;
    e = ls > 0 ? ls - 1 : 0;
  }
  if (s >= e) { s = 0; e = 0; }
  return [s, e];
}

/** What the block of a heading says about its article: the level, the title
 *  and the places of the heading in the text. */
function headOf(m, b) {
  const first = b.children && b.children[0];
  const line = first && first.line != null ? first.line : m.lineOf(b.start);
  let headEnd = lineStop(m, line);
  let title;
  if (b.setext) {
    /* the title is the text of the block; the underline under it belongs to
       the heading (it is a block of its own in the tree) */
    title = m.read(b.start, b.end).replace(/\n+$/, '').trim();
    const endLine = m.lineOf(Math.max(b.start, b.end - 1));
    const next = endLine + 1;
    if (next < m.lineCount() && SETEXT_RE.test(m.read(m.lineStart(next), lineStop(m, next)))) headEnd = lineStop(m, next);
    else headEnd = Math.max(headEnd, b.end);
  } else {
    const raw = m.read(b.start, headEnd);
    const mm = raw.match(ATX_RE);
    title = (mm ? (mm[1] || '') : raw).trim();
  }
  return { block: b, level: b.level || 1, title, headStart: b.start, headEnd, setext: !!b.setext, art: null };
}

/** An article: the head and the text under it, up to the next heading. */
function articleOf(m, h, end) {
  const len = m.length;
  let from = h.headEnd;
  if (from < len && m.read(from, from + 1) === NL) from++;
  if (from > end) from = end;
  const art = {
    level: h.level, title: h.title, setext: h.setext,
    start: h.headStart, headStart: h.headStart, headEnd: h.headEnd, end,
    /* the place right after the line of the heading: the comment of the
       geometry is written here when the node has none */
    afterHead: from,
    geom: null, geomStart: -1, geomEnd: -1,
    bodyStart: from, bodyEnd: from,
    hasText: false, lines: 0, options: [], links: [],
  };
  /* the comment of the geometry: the first line under the heading */
  let bodyFrom = from;
  if (from < end) {
    const firstLine = m.read(from, Math.min(lineStop(m, m.lineOf(from)), end));
    const g = firstLine.match(GEOM_RE);
    if (g) {
      art.geom = { x: +g[1], y: +g[2], w: +g[3], h: +g[4], o: g[5] != null ? +g[5] : 0 };
      art.geomStart = from;
      art.geomEnd = from + firstLine.length;
      bodyFrom = (art.geomEnd < end && m.read(art.geomEnd, art.geomEnd + 1) === NL) ? art.geomEnd + 1 : art.geomEnd;
    }
  }
  /* the text of the article without the empty lines around it */
  const [s, e] = trimmed(m.read(bodyFrom, end));
  art.bodyStart = bodyFrom + s;
  art.bodyEnd = bodyFrom + e;
  const lines = m.read(art.bodyStart, art.bodyEnd).split(NL);
  art.hasText = lines.some(l => plain(l).trim() !== '');
  art.lines = lines.length;
  art.options = optionsOf(lines);
  art.links = linksOf(lines, art.options);
  return art;
}

/** The text before the first heading: the block of the implicit H1 (the spec
 *  of the graph, 2.1) - the same trimming, the same options and links. */
function leadOf(m, leadEnd) {
  if (!(leadEnd > 0)) return null;
  const raw = m.read(0, leadEnd);
  const [s, e] = trimmed(raw);
  const lines = raw.slice(s, e).split(NL);
  const options = optionsOf(lines);
  return {
    start: -1, headStart: -1, headEnd: -1, end: leadEnd, afterHead: 0,
    geom: null, geomStart: -1, geomEnd: -1,
    bodyStart: s, bodyEnd: e,
    hasText: lines.some(l => plain(l).trim() !== ''),
    lines: lines.length, options, links: linksOf(lines, options),
  };
}

/** The article moves with the text: every place it has grows by d. */
function shiftArticle(art, d) {
  art.start += d; art.headStart += d; art.headEnd += d; art.end += d;
  art.afterHead += d; art.bodyStart += d; art.bodyEnd += d;
  if (art.geomStart >= 0) { art.geomStart += d; art.geomEnd += d; }
  return art;
}

/** The graph of the text of a model: the articles in the order of the text.
 *  m: the model (read, length, lineOf, lineEnd, lineStart, lineText, lineCount);
 *  cst: the tree of the blocks of the same text.
 *  The state it returns is what the next update works from: the tree it was
 *  made of, the head of every article with the block it stands for, the
 *  articles themselves. */
function buildGraph(m, cst) {
  const len = m.length;
  const heads = [];
  for (const b of (cst.children || [])) {
    if (b.type !== 'heading') continue;
    heads.push(headOf(m, b));
  }
  const arts = [];
  for (let i = 0; i < heads.length; i++) {
    const art = articleOf(m, heads[i], i + 1 < heads.length ? heads[i + 1].headStart : len);
    heads[i].art = art;
    arts.push(art);
  }
  const lead = leadOf(m, heads.length ? heads[0].headStart : len);
  return { tree: cst, len, heads, arts, lead, out: { len, arts, lead } };
}

/** The graph of the text after ONE change of the tree of the blocks: tree.base
 *  is the tree the state was made of.  Only the articles the change touches
 *  are read again: an article whose heading was parsed again, an article whose
 *  text (before or after the change) holds a block of the piece.  The other
 *  articles keep their options and links and move with the text. */
function updateGraph(m, state, tree) {
  const len = m.length;
  const dropped = tree.dropped || [];
  const rb = tree.rebuilt;
  const fresh = rb ? tree.children.slice(rb.from, rb.to + 1) : [];
  const freshSet = new Set(fresh);
  /* the range of the piece: in the text before the change and in the text of now */
  let oldLo = Infinity, oldHi = -1, newLo = Infinity, newHi = -1;
  for (const b of dropped) { if (b.start < oldLo) oldLo = b.start; if (b.end > oldHi) oldHi = b.end; }
  for (const b of fresh) { if (b.start < newLo) newLo = b.start; if (b.end > newHi) newHi = b.end; }
  const hits = (lo, hi, a, b) => lo < b && a < hi;
  /* the heads: the ones that are still there move with the text, the ones of
     the piece come in their place */
  const heads = [];
  const freshHeads = [];
  for (const b of fresh) if (b.type === 'heading') freshHeads.push(headOf(m, b));
  let fi = 0;
  for (const h of state.heads) {
    if (!freshSet.has(h.block) && dropped.indexOf(h.block) >= 0) continue;
    const d = h.block.start - h.headStart;
    while (fi < freshHeads.length && freshHeads[fi].headStart < h.block.start) heads.push(freshHeads[fi++]);
    heads.push(d ? { block: h.block, level: h.level, title: h.title, setext: h.setext, headStart: h.headStart + d, headEnd: h.headEnd + d, art: h.art } : h);
  }
  while (fi < freshHeads.length) heads.push(freshHeads[fi++]);
  /* the articles */
  const arts = [];
  for (let i = 0; i < heads.length; i++) {
    const h = heads[i];
    const end = i + 1 < heads.length ? heads[i + 1].headStart : len;
    const old = h.art;
    const dirty = !old || hits(oldLo, oldHi, old.headStart, old.end) || hits(newLo, newHi, h.headStart, end);
    const art = dirty ? articleOf(m, h, end) : shiftArticle(old, h.headStart - old.headStart);
    art.end = end;
    h.art = art;
    arts.push(art);
  }
  /* the text before the first heading */
  const leadEnd = heads.length ? heads[0].headStart : len;
  const oldLeadEnd = state.heads.length ? state.heads[0].headStart : state.len;
  let lead = null;
  if (leadEnd > 0) {
    const dirty = !state.lead || hits(oldLo, oldHi, 0, oldLeadEnd) || hits(newLo, newHi, 0, leadEnd);
    lead = dirty ? leadOf(m, leadEnd) : state.lead;
  }
  return { tree, len, heads, arts, lead, out: { len, arts, lead } };
}

module.exports = { buildGraph, updateGraph };
