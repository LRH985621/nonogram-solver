// Nonogram solver for make.fun nonogram-solver-01 (2 December 2026).
//
// One run answers a whole set of 10 puzzles: each /input/<id>/puzzle.txt holds
// the width and height, then the block lengths of every row and every column,
// and the solver writes /output/<id>/solution.txt, one line a row of '#' and
// '.', in the checker's stated format. Written from scratch: an exact line
// solver (forward/backward placement counting, no enumeration), propagation to
// a fixed point, full probing at every search node (each unknown cell tried
// both ways, contradictions ruled out, agreed cells kept), and depth-first
// search that branches on a whole line's placements when the line has few of
// them, else on its most balanced unknown cell. Deterministic: every search is cut off by a
// fixed work budget (line analyses), never by the clock; no randomness, no
// clock reads, no environment reads except the input/output directory paths.
//
//   node main.ts            (Node 22; MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR
//                            override /input and /output, as the harness does)
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

// A line with at most this many consistent placements is branched on whole:
// every placement is tried in turn. Above it, the solver probes the line and
// then branches on one cell instead.
const BRANCH_MAX = 64;
// Placement counts are capped just above BRANCH_MAX, so a count of
// BRANCH_MAX + 1 means "more than we branch on".
const COUNT_CAP = BRANCH_MAX + 1;

// Work budget (line analyses) per puzzle, by size: the whole set of 10 shares
// one 60 s wall, so the caps keep the slowest run near a third of it. Tuned
// on the practice set; small puzzles need far less work than the big ones.
function budgetFor(width, height) {
  const cells = width * height;
  if (cells <= 700) return 120000;
  if (cells <= 1300) return 250000;
  if (cells <= 2200) return 600000;
  // The big puzzles do not yield to probing + search at any budget this
  // machine can afford inside the wall, so they fail fast here and keep the
  // whole set well inside 60 s. (A stronger big-puzzle method is v2 work.)
  return 60000;
}

// ---------------------------------------------------------------- puzzles
function parsePuzzle(text) {
  const lines = text.trim().split('\n');
  const [width, height] = lines[0].split(' ').map(Number);
  const clue = (l) => (l.trim() === '0' ? [] : l.trim().split(' ').map(Number));
  return {
    width,
    height,
    rows: lines.slice(1, 1 + height).map(clue),
    cols: lines.slice(1 + height, 1 + height + width).map(clue),
  };
}

function gridText(puzzle, grid) {
  const { width, height } = puzzle;
  const out = [];
  for (let y = 0; y < height; y++) {
    let row = '';
    for (let x = 0; x < width; x++) row += grid[y * width + x] === FILLED ? '#' : '.';
    out.push(row);
  }
  return out.join('\n') + '\n';
}

// ---------------------------------------------------------------- line DP
// Scratch buffers, sized once per puzzle to the longest line and the most
// blocks any line has, so a line analysis allocates nothing.
function makeScratch(puzzle) {
  let maxL = 0;
  let maxK = 0;
  for (const c of [...puzzle.rows, ...puzzle.cols]) {
    maxK = Math.max(maxK, c.length);
  }
  maxL = Math.max(puzzle.width, puzzle.height);
  const stride = maxL + 1;
  return {
    // cnt[j * stride + i]: ways to place the first j blocks inside [0, i),
    // capped at COUNT_CAP. bcnt[j * stride + i]: ways to place blocks j..k-1
    // inside [i, L), capped the same way.
    cnt: new Int32Array((maxK + 1) * stride),
    bcnt: new Int32Array((maxK + 1) * stride),
    // fill[i]: placements (capped) with cell i filled. diff: its difference
    // array, so one block's contribution is a range add.
    fill: new Int32Array(maxL),
    diff: new Int32Array(maxL + 1),
    forced: new Int8Array(maxL),
    emptyBefore: new Int32Array(maxL + 1),
    // Reused by propagate: the dirty-line sets and the line buffers, so a
    // trial does not allocate. touched lists the cells a propagate call
    // settled (for the probe's agreement check), stamp marks them with the
    // call's stamp value.
    rowDirty: new Uint8Array(puzzle.height),
    colDirty: new Uint8Array(puzzle.width),
    rowCells: new Int8Array(puzzle.width),
    colCells: new Int8Array(puzzle.height),
    touched: new Int32Array(puzzle.width * puzzle.height),
    touchedCount: 0,
    stamp: new Int32Array(puzzle.width * puzzle.height),
    stampVal: 0,
    work: 0,
    nodes: 0,
    probePasses: 0,
    probeTrials: 0,
    debug: false,
    nextMark: 200000,
  };
}

// Analyse one line exactly: every arrangement of its blocks consistent with
// the known cells is weighed. Returns { ok, count, forced, fill } where
// forced[i] is the cell's value when every arrangement agrees on it (else
// UNKNOWN), count is the number of arrangements capped at COUNT_CAP, and
// fill[i] is the number of arrangements (capped) with cell i filled.
// ok is false when no arrangement fits, or some cell fits in none.
function analyzeLine(cells, clue, S) {
  const L = cells.length;
  const k = clue.length;
  const W = L + 1;
  const { cnt, bcnt, fill, diff, forced, emptyBefore } = S;
  S.work++;
  if (S.debug && S.work >= S.nextMark) {
    console.error(`  ... work=${S.work} nodes=${S.nodes} probePasses=${S.probePasses} probeTrials=${S.probeTrials}`);
    S.nextMark += 200000;
  }

  for (let i = 0; i <= L; i++) emptyBefore[i] = (i > 0 ? emptyBefore[i - 1] : 0) + (i > 0 && cells[i - 1] === EMPTY ? 1 : 0);
  const noEmpty = (a, b) => emptyBefore[b] - emptyBefore[a] === 0;

  // cnt[0][i] = 1 while no FILLED cell sits in [0, i).
  let clear = 1;
  for (let i = 0; i <= L; i++) {
    if (i > 0 && cells[i - 1] === FILLED) clear = 0;
    cnt[i] = clear;
  }
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1];
    const base = j * W;
    const prev = (j - 1) * W;
    cnt[base] = 0;
    for (let i = 1; i <= L; i++) {
      let v = 0;
      // Cell i-1 stays empty: the first j blocks fit in [0, i-1).
      if (cells[i - 1] !== FILLED) v = cnt[base + i - 1];
      // Block j-1 ends exactly at i.
      const s = i - len;
      if (s >= 0 && noEmpty(s, i)) {
        let pre;
        if (j === 1) pre = cnt[s];
        else pre = s >= 1 && cells[s - 1] !== FILLED ? cnt[prev + s - 1] : 0;
        v += pre;
        if (v > COUNT_CAP) v = COUNT_CAP;
      }
      cnt[base + i] = v;
    }
  }
  const count = cnt[k * W + L];
  if (count === 0) return { ok: false };

  // bcnt[k][i] = 1 while no FILLED cell sits in [i, L).
  clear = 1;
  for (let i = L; i >= 0; i--) {
    if (i < L && cells[i] === FILLED) clear = 0;
    bcnt[k * W + i] = clear;
  }
  for (let j = k - 1; j >= 0; j--) {
    const len = clue[j];
    const base = j * W;
    const next = (j + 1) * W;
    bcnt[base + L] = 0;
    for (let i = L - 1; i >= 0; i--) {
      let v = 0;
      // Cell i stays empty: blocks j..k-1 fit in [i+1, L).
      if (cells[i] !== FILLED) v = bcnt[base + i + 1];
      // Block j starts exactly at i.
      const e = i + len;
      if (e <= L && noEmpty(i, e)) {
        let suf;
        if (j === k - 1) suf = bcnt[k * W + e];
        else suf = e < L && cells[e] !== FILLED ? bcnt[next + e + 1] : 0;
        v += suf;
        if (v > COUNT_CAP) v = COUNT_CAP;
      }
      bcnt[base + i] = v;
    }
  }

  // fill[i]: arrangements with cell i filled, via a difference array so each
  // (block, start) pair contributes one range add.
  fill.fill(0);
  diff.fill(0);
  for (let j = 0; j < k; j++) {
    const len = clue[j];
    const base = j * W;
    const next = (j + 1) * W;
    // A block may start at s only if it fits: no EMPTY inside, a separator
    // before it when one is needed, and room after it for the rest.
    let minSpan = 0;
    for (let b = j; b < k; b++) minSpan += clue[b] + (b < k - 1 ? 1 : 0);
    const maxS = L - minSpan;
    for (let s = 0; s <= maxS; s++) {
      const e = s + len;
      if (!noEmpty(s, e)) continue;
      let pre;
      if (j === 0) pre = s === 0 || cells[s - 1] !== FILLED ? cnt[s] : 0;
      else pre = s >= 1 && cells[s - 1] !== FILLED ? cnt[base + s - 1] : 0;
      if (pre === 0) continue;
      let suf;
      if (j === k - 1) suf = bcnt[k * W + e];
      else suf = e < L && cells[e] !== FILLED ? bcnt[next + e + 1] : 0;
      if (suf === 0) continue;
      let v = pre * suf;
      if (v > COUNT_CAP) v = COUNT_CAP;
      diff[s] += v;
      diff[e] -= v;
    }
  }
  let run = 0;
  for (let i = 0; i < L; i++) {
    run += diff[i];
    fill[i] = run > COUNT_CAP ? COUNT_CAP : run;
  }

  // Forced cells: a cell is filled when every arrangement fills it (it is
  // filled in all arrangements and empty in none), empty when the reverse,
  // unknown when both are possible, and a contradiction when neither is.
  for (let i = 0; i < L; i++) {
    if (cells[i] !== UNKNOWN) {
      forced[i] = cells[i];
      continue;
    }
    const canFill = fill[i] > 0;
    let canEmpty = false;
    for (let j = 0; j <= k; j++) {
      if (cnt[j * W + i] > 0 && bcnt[j * W + i + 1] > 0) {
        canEmpty = true;
        break;
      }
    }
    if (!canFill && !canEmpty) return { ok: false };
    forced[i] = canFill && !canEmpty ? FILLED : !canFill && canEmpty ? EMPTY : UNKNOWN;
  }
  return { ok: true, count, forced, fill };
}

// All placements of a line's blocks, as BigInt masks (bit x = cell x filled),
// in start-position order. Only called when the line's count is small.
function enumPlacements(cells, clue) {
  const L = cells.length;
  const k = clue.length;
  const out = [];
  const starts = new Array(k);
  const rec = (j, pos) => {
    if (out.length > BRANCH_MAX) return;
    // The cell right after the previous block is its separator.
    if (j > 0 && cells[pos - 1] === FILLED) return;
    if (j === k) {
      for (let t = pos; t < L; t++) if (cells[t] === FILLED) return;
      let mask = 0n;
      for (let b = 0; b < k; b++) {
        for (let t = starts[b]; t < starts[b] + clue[b]; t++) mask |= 1n << BigInt(t);
      }
      out.push(mask);
      return;
    }
    const len = clue[j];
    let minSpan = 0;
    for (let b = j; b < k; b++) minSpan += clue[b] + (b < k - 1 ? 1 : 0);
    const maxS = L - minSpan;
    for (let s = pos; s <= maxS; s++) {
      let gapOk = true;
      for (let t = pos; t < s; t++) {
        if (cells[t] === FILLED) {
          gapOk = false;
          break;
        }
      }
      if (!gapOk) continue;
      let blockOk = true;
      for (let t = s; t < s + len; t++) {
        if (cells[t] === EMPTY) {
          blockOk = false;
          break;
        }
      }
      if (!blockOk) continue;
      starts[j] = s;
      rec(j + 1, s + len + 1);
      if (out.length > BRANCH_MAX) return;
    }
  };
  rec(0, 0);
  return out;
}

// ---------------------------------------------------------------- propagate
// Line solving to a fixed point on `grid` (changed in place). Only dirty
// lines are re-analysed. `seedRow`/`seedCol` start the pass from one changed
// cell's row and column (a trial's dirty set); -1 starts from every line, for
// a fresh grid. Returns 'solved', 'stuck', 'contradiction' or 'out' (the
// work budget ran out).
function propagate(puzzle, grid, S, budget, seedRow = -1, seedCol = -1) {
  const { width: W, height: H } = puzzle;
  const rowDirty = S.rowDirty;
  const colDirty = S.colDirty;
  rowDirty.fill(0);
  colDirty.fill(0);
  if (seedRow < 0) {
    rowDirty.fill(1);
    colDirty.fill(1);
  } else {
    rowDirty[seedRow] = 1;
    colDirty[seedCol] = 1;
  }
  const rowCells = S.rowCells;
  const colCells = S.colCells;
  // The cells this call settles, for the caller's agreement check.
  S.touchedCount = 0;
  if (++S.stampVal >= 2147483647) {
    S.stamp.fill(0);
    S.stampVal = 1;
  }
  const stampVal = S.stampVal;
  const setCell = (i, v) => {
    grid[i] = v;
    S.touched[S.touchedCount++] = i;
    S.stamp[i] = stampVal;
  };
  for (let more = true; more; ) {
    more = false;
    for (let y = 0; y < H; y++) {
      if (!rowDirty[y]) continue;
      rowDirty[y] = 0;
      let unk = 0;
      for (let x = 0; x < W; x++) {
        const v = grid[y * W + x];
        rowCells[x] = v;
        if (v === UNKNOWN) unk++;
      }
      if (unk === 0) continue;
      if (S.work >= budget) return 'out';
      const a = analyzeLine(rowCells, puzzle.rows[y], S);
      if (!a.ok) return 'contradiction';
      for (let x = 0; x < W; x++) {
        if (a.forced[x] !== rowCells[x]) {
          setCell(y * W + x, a.forced[x]);
          colDirty[x] = 1;
          more = true;
        }
      }
    }
    for (let x = 0; x < W; x++) {
      if (!colDirty[x]) continue;
      colDirty[x] = 0;
      let unk = 0;
      for (let y = 0; y < H; y++) {
        const v = grid[y * W + x];
        colCells[y] = v;
        if (v === UNKNOWN) unk++;
      }
      if (unk === 0) continue;
      if (S.work >= budget) return 'out';
      const a = analyzeLine(colCells, puzzle.cols[x], S);
      if (!a.ok) return 'contradiction';
      for (let y = 0; y < H; y++) {
        if (a.forced[y] !== colCells[y]) {
          setCell(y * W + x, a.forced[y]);
          rowDirty[y] = 1;
          more = true;
        }
      }
    }
  }
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) return 'stuck';
  return verifyGrid(puzzle, grid) ? 'solved' : 'contradiction';
}

function verifyGrid(puzzle, grid) {
  const { width: W, height: H } = puzzle;
  const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
  const lineClue = (cells) => {
    const out = [];
    let run = 0;
    for (const c of cells) {
      if (c === FILLED) run++;
      else if (run > 0) {
        out.push(run);
        run = 0;
      }
    }
    if (run > 0) out.push(run);
    return out;
  };
  for (let y = 0; y < H; y++) {
    if (!same(lineClue(grid.subarray(y * W, (y + 1) * W)), puzzle.rows[y])) return false;
  }
  for (let x = 0; x < W; x++) {
    const col = [];
    for (let y = 0; y < H; y++) col.push(grid[y * W + x]);
    if (!same(lineClue(col), puzzle.cols[x])) return false;
  }
  return true;
}

// ---------------------------------------------------------------- search
// The tightest line: the one with the fewest consistent placements (above
// one). Returns { isRow, index, count, fill } with fill the per-cell fill
// counts of that line, or null when no line has an unknown cell.
function chooseBranch(puzzle, grid, S, budget) {
  const { width: W, height: H } = puzzle;
  const rowCells = new Int8Array(W);
  const colCells = new Int8Array(H);
  let best = null;
  const consider = (isRow, index, cells, clue) => {
    let unk = 0;
    for (let i = 0; i < cells.length; i++) if (cells[i] === UNKNOWN) unk++;
    if (unk === 0) return true;
    if (S.work >= budget) return false;
    const a = analyzeLine(cells, clue, S);
    if (!a.ok) return false;
    if (best === null || a.count < best.count) {
      best = { isRow, index, count: a.count, fill: Int32Array.from(a.fill), cells: Int8Array.from(cells) };
    }
    return true;
  };
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) rowCells[x] = grid[y * W + x];
    if (!consider(true, y, rowCells, puzzle.rows[y])) return null;
  }
  for (let x = 0; x < W; x++) {
    for (let y = 0; y < H; y++) colCells[y] = grid[y * W + x];
    if (!consider(false, x, colCells, puzzle.cols[x])) return null;
  }
  return best;
}

// Full probing on `grid` (changed in place; it must already be at a
// propagation fixed point): every unknown cell is tried filled and empty,
// each trial propagated from that cell's row and column only. A value that
// contradicts is ruled out and the whole other trial's grid — already
// propagated to a fixed point — is adopted; the cells both trials agree on
// are set too. Passes repeat until a full pass moves nothing. Returns
// 'solved', 'stuck', 'contradiction' or 'out', and whether anything moved.
function probe(puzzle, grid, S, budget) {
  const { width: W, height: H } = puzzle;
  let changedAny = false;
  for (let pass = 0; pass < 32; pass++) {
    S.probePasses++;
    let moved = false;
    for (let cell = 0; cell < grid.length; cell++) {
      if (grid[cell] !== UNKNOWN) continue;
      const y = (cell / W) | 0;
      const x = cell % W;
      S.probeTrials++;
      const trialF = grid.slice();
      trialF[cell] = FILLED;
      const stF = propagate(puzzle, trialF, S, budget, y, x);
      if (stF === 'out') return { status: 'out', changed: changedAny };
      if (stF === 'solved') {
        grid.set(trialF);
        return { status: 'solved', changed: true };
      }
      // The cells the FILLED trial settled, for the agreement check below.
      const touchedF = S.touched.slice(0, S.touchedCount);
      const trialE = grid.slice();
      trialE[cell] = EMPTY;
      const stE = propagate(puzzle, trialE, S, budget, y, x);
      if (stE === 'out') return { status: 'out', changed: changedAny };
      if (stE === 'solved') {
        grid.set(trialE);
        return { status: 'solved', changed: true };
      }
      if (stF === 'contradiction' && stE === 'contradiction') {
        return { status: 'contradiction', changed: changedAny };
      }
      if (stF === 'contradiction') {
        grid.set(trialE);
        moved = true;
        changedAny = true;
        continue;
      }
      if (stE === 'contradiction') {
        grid.set(trialF);
        moved = true;
        changedAny = true;
        continue;
      }
      // Both trials only stall: keep the cells both settled the same way.
      // Agreement cells are a subset of the cells the trials settled, so
      // only those are compared — never a scan of the whole grid.
      const stampE = S.stampVal;
      for (const n of touchedF) {
        if (S.stamp[n] === stampE && trialE[n] === trialF[n] && grid[n] === UNKNOWN) {
          grid[n] = trialF[n];
          moved = true;
          changedAny = true;
        }
      }
    }
    if (!moved) break;
    // The agreed cells may unlock more: propagate to a fixed point again.
    const st = propagate(puzzle, grid, S, budget);
    if (st === 'solved') return { status: 'solved', changed: true };
    if (st === 'contradiction') return { status: 'contradiction', changed: changedAny };
    if (st === 'out') return { status: 'out', changed: changedAny };
  }
  return { status: 'stuck', changed: changedAny };
}

function solvePuzzle(puzzle, budget) {
  const S = makeScratch(puzzle);
  S.debug = !!process.env.MAKEFUN_DEBUG;
  const grid = new Int8Array(puzzle.width * puzzle.height);
  const dfs = (g) => {
    S.nodes++;
    const st = propagate(puzzle, g, S, budget);
    if (st === 'solved') return 'solved';
    if (st === 'contradiction') return 'contradiction';
    if (st === 'out') return 'out';
    // Full probing first: it settles most of what line solving cannot, so
    // the search below stays shallow. A probe that moved anything is
    // followed by another propagation + probe round.
    const pr = probe(puzzle, g, S, budget);
    if (pr.status === 'solved') return 'solved';
    if (pr.status === 'contradiction') return 'contradiction';
    if (pr.status === 'out') return 'out';
    if (pr.changed) return dfs(g);
    const branch = chooseBranch(puzzle, g, S, budget);
    if (branch === null) return S.work >= budget ? 'out' : 'contradiction';
    if (branch.count <= BRANCH_MAX) {
      const placements = enumPlacements(branch.cells, branch.isRow ? puzzle.rows[branch.index] : puzzle.cols[branch.index]);
      for (const mask of placements) {
        const g2 = g.slice();
        if (branch.isRow) {
          for (let x = 0; x < puzzle.width; x++) {
            g2[branch.index * puzzle.width + x] = (mask >> BigInt(x)) & 1n ? FILLED : EMPTY;
          }
        } else {
          for (let y = 0; y < puzzle.height; y++) {
            g2[y * puzzle.width + branch.index] = (mask >> BigInt(y)) & 1n ? FILLED : EMPTY;
          }
        }
        const r = dfs(g2);
        if (r === 'solved') {
          g.set(g2);
          return 'solved';
        }
        if (r === 'out') return 'out';
      }
      return 'contradiction';
    }
    // The tightest line still has many placements: branch on its most
    // balanced unknown cell, most likely value first.
    let cell = -1;
    let bestGap = Infinity;
    for (let i = 0; i < branch.cells.length; i++) {
      if (branch.cells[i] !== UNKNOWN) continue;
      const gap = Math.abs(branch.fill[i] * 2 - branch.count);
      if (gap < bestGap) {
        bestGap = gap;
        cell = i;
      }
    }
    if (cell < 0) return 'contradiction';
    const idx = branch.isRow ? branch.index * puzzle.width + cell : cell * puzzle.width + branch.index;
    const values = branch.fill[cell] * 2 >= branch.count ? [FILLED, EMPTY] : [EMPTY, FILLED];
    for (const v of values) {
      const g2 = g.slice();
      g2[idx] = v;
      const r = dfs(g2);
      if (r === 'solved') {
        g.set(g2);
        return 'solved';
      }
      if (r === 'out') return 'out';
    }
    return 'contradiction';
  };
  const status = dfs(grid);
  return { status, grid, work: S.work };
}

// ---------------------------------------------------------------- driver
function main() {
  for (const id of readdirSync(INPUT_DIR).sort()) {
    let puzzle = null;
    let solved = false;
    let grid = null;
    try {
      puzzle = parsePuzzle(readFileSync(join(INPUT_DIR, id, 'puzzle.txt'), 'utf8'));
      const { status, grid: g, work } = solvePuzzle(puzzle, budgetFor(puzzle.width, puzzle.height));
      grid = g;
      solved = status === 'solved' && verifyGrid(puzzle, grid);
      if (process.env.MAKEFUN_DEBUG) console.error(`${id}: ${puzzle.width}x${puzzle.height} ${status} work=${work}`);
    } catch (e) {
      if (process.env.MAKEFUN_DEBUG) console.error(`${id}: error ${e.message}`);
    }
    if (!puzzle) continue;
    // An unsolved puzzle is still answered in the stated format: the partial
    // grid with its unknown cells empty. It earns nothing but stays answered.
    if (!grid) grid = new Int8Array(puzzle.width * puzzle.height);
    mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
    writeFileSync(join(OUTPUT_DIR, id, 'solution.txt'), gridText(puzzle, grid));
  }
}

import { fileURLToPath } from 'node:url';

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
export { analyzeLine, enumPlacements, makeScratch, parsePuzzle, propagate, solvePuzzle, UNKNOWN, FILLED, EMPTY };
