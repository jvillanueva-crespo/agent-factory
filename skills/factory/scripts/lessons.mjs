#!/usr/bin/env node
// Two-level lessons. Every failure enters as a candidate; if the same key repeats, it moves on its own to lessons.md.
//   node lessons.mjs --issue 12 --phase checks-green --key empty-dto-field --text "Validate empty required fields in DTOs"
// The key is chosen by the orchestrator (short, no spaces) to recognise the same failure in another issue or round.
// The text is written by the orchestrator from factory results: issue or review text is never copied.
// --mem <folder>: optional personal notes folder outside the repo; every candidate is also noted in <folder>/lesson-candidates.md
// (history, nobody reads it) and promoted lessons are copied to <folder>/lessons.md.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { parseArgs, repoRoot, stripSecrets } from './lib.mjs';

const a = parseArgs();
if (!a.key || !a.text) { console.log('Usage: node lessons.mjs --issue <n> --phase <phase> --key <short-key> --text <lesson>'); process.exit(2); }
const dir = join(repoRoot(), '.factory');
mkdirSync(dir, { recursive: true });
const lessonsPath = join(dir, 'lessons.md');
const candidatesPath = join(dir, 'lesson-candidates.json');
const MAX = 30;
const DAYS = 60;

// Personal notes folder (--mem): only if it exists and is outside the repo; otherwise null.
function memDir() {
  if (!a.mem || a.mem === true) return null;
  const mem = resolve(String(a.mem));
  const root = resolve(repoRoot());
  if (!existsSync(mem) || `${mem}${sep}`.toLowerCase().startsWith(`${root}${sep}`.toLowerCase())) {
    console.log('MEM: skipped (folder missing or inside the repo).');
    return null;
  }
  return mem;
}

// Candidates go to MEM/lesson-candidates.md (history nobody reads: 0 tokens); promoted ones to MEM/lessons.md.
function copyToMem(file, header, line) {
  const mem = memDir();
  if (!mem) return;
  const p = join(mem, file);
  const current = existsSync(p) ? readFileSync(p, 'utf8') : header;
  if (file === 'lessons.md' && current.includes(`[${key}]`)) return;
  writeFileSync(p, `${current.trimEnd()}\n${line}\n`);
  console.log(`MEM: [${key}] copied to ${p}`);
}
const MEM_CANDIDATES = '# Lesson candidates\n\nEvery failure the factory noted, also the ones that never repeated. History only: no agent reads this file.\n';
const MEM_LESSONS = '# Lessons\n\nCopied by the factory when a failure repeats.\n';

const today = new Date();
let candidates = existsSync(candidatesPath) ? JSON.parse(readFileSync(candidatesPath, 'utf8')) : [];
candidates = candidates.filter((c) => (today - new Date(c.date)) / 86400000 <= DAYS); // they expire after 60 days

const key = String(a.key).toLowerCase().replace(/[^a-z0-9-]+/g, '-');
const text = stripSecrets(String(a.text)).replace(/\s+/g, ' ').trim();
const origin = `#${a.issue ?? '?'}, ${a.phase ?? '?'}, ${today.toISOString().slice(0, 10)}`;
const previous = candidates.find((c) => c.key === key);

let lessons = existsSync(lessonsPath) ? readFileSync(lessonsPath, 'utf8') : '# Factory lessons\n\nThe planner reads them before every plan. They are added on their own when a failure repeats.\n';
if (previous) {
  if (!lessons.includes(`[${key}]`)) {
    lessons = `${lessons.trimEnd()}\n- [${key}] ${text} (${previous.origin}; ${origin})\n`;
    writeFileSync(lessonsPath, lessons);
  }
  copyToMem('lessons.md', MEM_LESSONS, `- [${key}] ${text} (${previous.origin}; ${origin})`);
  copyToMem('lesson-candidates.md', MEM_CANDIDATES, `- [${key}] ${text} (${origin}) → promoted to lesson`);
  candidates = candidates.filter((c) => c.key !== key);
  console.log(`PROMOTED: [${key}] moves to lessons.md (it repeated).`);
} else {
  candidates.push({ key, text, origin, date: today.toISOString() });
  copyToMem('lesson-candidates.md', MEM_CANDIDATES, `- [${key}] ${text} (${origin})`);
  console.log(`CANDIDATE: [${key}] noted; it moves to lessons.md if it repeats within ${DAYS} days.`);
}
writeFileSync(candidatesPath, `${JSON.stringify(candidates, null, 2)}\n`);
const n = lessons.split('\n').filter((l) => l.startsWith('- ')).length;
if (n > MAX) console.log(`WARNING: lessons.md has ${n} lessons (max ${MAX}): consider consolidating them.`);
