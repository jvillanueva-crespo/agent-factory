#!/usr/bin/env node
// Refreshes the traceability matrix in the body of a PR after a fix (0 tokens). Run it from the repo root.
//   node pr-trace.mjs --issue 12 --pr 34 [--dry-run]
// It replaces the block that starts at "## Traceability" (with or without "· issue #<n>", or both) with runs/<n>/traceability.md.
// Exit code: 0 = refreshed or already up to date, 2 = usage or environment error.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs, repoRoot, run, runDir, tail } from './lib.mjs';

const a = parseArgs();
if (!a.issue || !a.pr) { console.log('Usage: node pr-trace.mjs --issue <n> --pr <PR number> [--dry-run]'); process.exit(2); }
const dir = repoRoot();
const out = runDir(dir, a.issue);
const matrix = join(out, 'traceability.md');
if (!existsSync(matrix)) { console.log(`No ${matrix}: run traceability.mjs first.`); process.exit(2); }
const fresh = readFileSync(matrix, 'utf8').replace(/\r\n/g, '\n').trim();

const got = run(`gh pr view ${a.pr} --json body --jq .body`, dir);
if (!got.ok) { console.log(`Could not read PR #${a.pr}:\n${tail(got.output, 3).join('\n')}`); process.exit(2); }
const body = got.output.replace(/\r\n/g, '\n').trimEnd();
const lines = body.split('\n');

const start = lines.findIndex((l) => /^## Traceability\b/.test(l));
if (start < 0) { console.log(`The body of PR #${a.pr} has no traceability matrix: nothing to refresh.`); process.exit(0); }
let end = lines.length;
for (let i = start + 1; i < lines.length; i++) {
  if (/^## (?!Traceability)|^(close[sd]?|fix(e[sd])?|resolve[sd]?) +#\d+/i.test(lines[i])) { end = i; break; }
}
const next = [...lines.slice(0, start), ...fresh.split('\n'), ...(end < lines.length ? ['', ...lines.slice(end)] : [])].join('\n');
if (next === body) { console.log(`PR #${a.pr}: the traceability is already up to date.`); process.exit(0); }
if (a['dry-run']) { console.log(`PR #${a.pr}: would replace lines ${start + 1}-${end} of the body (${lines.length} lines) with the ${fresh.split('\n').length} of traceability.md.`); process.exit(0); }

const file = join(out, 'pr-body.md');
writeFileSync(file, `${next}\n`);
const edit = run(`gh pr edit ${a.pr} --body-file "${file}"`, dir);
console.log(edit.ok ? `PR #${a.pr}: traceability refreshed in the body.` : `Could not edit PR #${a.pr}:\n${tail(edit.output, 3).join('\n')}`);
process.exit(edit.ok ? 0 : 2);
