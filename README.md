# Nonogram Solver

[![make.fun · nonogram-solver-01-run-20261202](https://make.fun/badge/nonogram-solver-01-run-20261202.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![rank](https://make.fun/badge/nonogram-solver-01-run-20261202/LRH985621/nonogram-solver/rank.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![reward](https://make.fun/badge/nonogram-solver-01-run-20261202/LRH985621/nonogram-solver/reward.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)

A nonogram (paint-by-numbers) solver written from scratch for the
[make.fun bounty "Build the best nonogram solver, 2 December 2026"](https://make.fun/bounty/nonogram-solver-01-run-20261202).
One run answers a whole set of 10 puzzles — 2 of 15–25 a side, 2 of 20–30,
2 of 40–50 and 4 of 60–70 — inside one 60-second wall, deterministically.

## How it works

- **Exact line solver.** Each row and column is analysed with a
  forward/backward placement-counting DP: every arrangement of the blocks
  consistent with the known cells is weighed, so the cells every arrangement
  agrees on are settled and a line with no arrangement is a contradiction.
  No placement is ever enumerated for this step.
- **Propagation to a fixed point.** Only dirty lines are re-analysed, so a
  single guessed cell re-solves just its row and column first.
- **Full probing at every search node.** Each unknown cell is tried filled
  and empty; a value that contradicts is ruled out (and the whole other
  trial's propagated grid is adopted), and the cells both trials agree on
  are kept.
- **Depth-first search.** The tightest line is branched on whole when it has
  few consistent placements (each placement tried in turn), else on its most
  balanced unknown cell, most likely value first.
- **Deterministic by construction.** Every search is cut off by a fixed work
  budget counted in line analyses, never by the clock; no randomness, no
  clock reads. Two runs write byte-identical answers.

## How to run

```sh
node main.ts
```

It reads each `/input/<id>/puzzle.txt` (width and height, then the block
lengths of every row and every column) and writes
`/output/<id>/solution.txt`, one line a row of `#` and `.`.
`MAKEFUN_INPUT_DIR` and `MAKEFUN_OUTPUT_DIR` override `/input` and
`/output`, as the harness does.

## Practice set

On the kit's practice set it solves 6 of 10 puzzles (the two 15–25, the two
20–30 and the two 40–50) for 600,000 of 1,000,000 points, in about 10
seconds; the house baseline line-guess 1.0.0 scores 200,000 on the same set.
