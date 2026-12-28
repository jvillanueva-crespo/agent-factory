#!/usr/bin/env node
// Deterministic gate of the factory (0 tokens). Run it from the repo root.
//   node checks.mjs --mode red      --issue 12 --sha <sha>
//   node checks.mjs --mode green    --issue 12 --red-sha <sha> [--ac AC-1,AC-2] [--step 1]
//   node checks.mjs --mode mutation --issue 12
// It works in its own worktree (.factory/wt/issue-<n>) on the local branch factory/issue-<n> (or on origin's, if it is ahead).
// --sha <commit>: the implementer's new commit. The local branch moves to it first, only forward.
// --at <commit>: red only. Checks that commit of the branch and moves nothing, for a branch that already carries the code.
// It prints at most 15 lines; the full output goes to .factory/runs/<n>/.
// Exit code: 0 = OK, 1 = FAIL, 2 = usage or environment error.
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  acLine, acOfTest, acsOfTest, findFiles, forWindows, git, isTestFile, matchesGlob, parseArgs, readConfig, readJUnit, readRedMap, repoRoot, run, runDir, tail, write,
} from './lib.mjs';

const a = parseArgs();
const mode = a.mode;
const issue = a.issue;
if (!['red', 'green', 'mutation'].includes(mode) || !issue) {
  console.log('Usage: node checks.mjs --mode red|green|mutation --issue <n> [--red-sha <sha>] [--ac AC-1,AC-2] [--step <n>]');
  process.exit(2);
}
if (a.at && (mode !== 'red' || a.sha)) { console.log('--at goes only with --mode red, and without --sha.'); process.exit(2); }

const dir = repoRoot();
const cfg = readConfig(dir);
const branch = a.branch || `factory/issue-${issue}`;
const base = `origin/${cfg.BASE_BRANCH}`;
const outDir = runDir(dir, issue);
const suffix = mode === 'green' && a.step ? `-${a.step}` : '';
const logPath = join(outDir, `checks-${mode}${suffix}.log`);
let log = '';
const failures = [];
const notes = [];

const finish = (ok, extra = []) => {
  write(logPath, log);
  const lines = [`VERDICT: ${ok ? 'OK' : 'FAIL'} (checks ${mode}${suffix}, issue #${issue})`, ...failures, ...notes, ...extra];
  console.log([...lines.slice(0, 14), `LOG: ${logPath}`].join('\n'));
  process.exit(ok ? 0 : 1);
};

// 1. Own worktree with the issue branch, clean and up to date.
const wt = join(dir, '.factory', 'wt', `issue-${issue}`);
const f = git(`fetch origin ${cfg.BASE_BRANCH}`, dir);
log += `$ git fetch\n${f.output}\n`;
if (!f.ok) { failures.push(`Could not fetch ${cfg.BASE_BRANCH} from origin.`); finish(false); }
// The branch is pushed only with the PR: until then its commits are in the local branch.
const local = `refs/heads/${branch}`;
const remote = `refs/remotes/origin/${branch}`;
if (a.sha) {
  const old = git(`rev-parse --verify --quiet ${local}`, dir);
  if (git('branch --show-current', dir).output.trim() === branch) { failures.push(`${branch} is checked out in the main folder: switch it to ${cfg.BASE_BRANCH} first.`); finish(false); }
  if (!/^[0-9a-f]{7,40}$/i.test(a.sha) || git(`cat-file -t ${a.sha}`, dir).output.trim() !== 'commit') { failures.push(`Commit ${a.sha} not found.`); finish(false); }
  if (old.ok && !git(`merge-base --is-ancestor ${local} ${a.sha}`, dir).ok) { failures.push(`${a.sha} does not come from ${branch}: the branch was not moved. Ask the user.`); finish(false); }
  const u = git(`update-ref ${local} ${a.sha}`, dir);
  if (!u.ok) { failures.push(`Could not move ${branch} to ${a.sha}.`); finish(false); }
}
const hasLocal = git(`rev-parse --verify --quiet ${local}`, dir).ok;
const hasRemote = git(`fetch origin +${local}:${remote}`, dir).ok;
const contains = (big, small) => git(`merge-base --is-ancestor ${small} ${big}`, dir).ok;
if (!hasLocal && !hasRemote) { failures.push(`${branch} does not exist, neither here nor on origin.`); finish(false); }
if (hasLocal && hasRemote && !contains(remote, local) && !contains(local, remote)) {
  failures.push(`${branch} and origin/${branch} have different commits: ask the user which one is right.`); finish(false);
}
let ref = hasLocal && !(hasRemote && contains(remote, local)) ? local : remote;
if (a.at) {
  if (!/^[0-9a-f]{7,40}$/i.test(a.at) || !contains(ref, a.at)) { failures.push(`Commit ${a.at} is not in ${branch}.`); finish(false); }
  ref = git(`rev-parse ${a.at}`, dir).output.trim();
}
log += `Checking ${ref}\n`;
if (!existsSync(wt)) {
  mkdirSync(join(dir, '.factory', 'wt'), { recursive: true });
  const w = git(`worktree add --detach "${wt}" ${ref}`, dir);
  log += `$ git worktree add\n${w.output}\n`;
  if (!w.ok) { failures.push('Could not create the checks worktree.'); finish(false); }
} else {
  const r = git(`checkout --detach --force ${ref}`, wt);
  git('clean -fd', wt);
  log += `$ git checkout ${ref}\n${r.output}\n`;
  if (!r.ok) { failures.push('Could not update the checks worktree.'); finish(false); }
}
// Untracked local files the build needs (## Factory → IMPL_COPY, e.g. local.properties). Never secrets.
for (const file of (cfg.IMPL_COPY || '').split(',').map((s) => s.trim()).filter(Boolean)) {
  if (existsSync(join(dir, file))) copyFileSync(join(dir, file), join(wt, file));
}

const reports = () => (cfg.TEST_REPORT ? cfg.TEST_REPORT.split(',').flatMap((g) => findFiles(wt, g.trim())) : []);
const step = (name, cmd) => {
  if (!cmd) return { ok: true, output: '' };
  // Reports of an earlier run do not count: a test that no longer exists would still show up.
  if (name.startsWith('TEST')) {
    reports().forEach((x) => rmSync(x, { force: true }));
    // Some reporters do not create their folder, and it is out of git: a clean worktree does not have it.
    for (const g of (cfg.TEST_REPORT || '').split(',').map((s) => s.trim().replace(/\\/g, '/')).filter(Boolean)) {
      const fixed = dirname(g.split('*')[0] + (g.includes('*') ? 'x' : ''));
      if (fixed !== '.' && !fixed.startsWith('/') && !/^[A-Za-z]:|(^|\/)\.\.(\/|$)/.test(fixed)) mkdirSync(join(wt, fixed), { recursive: true });
    }
  }
  const r = run(forWindows(cmd, wt), wt);
  log += `\n===== ${name}: ${cmd} (code ${r.code})\n${r.output}\n`;
  return r;
};

// JUnit results from the worktree (and a copy in runs/<n>/junit/).
const readTests = () => {
  if (!cfg.TEST_REPORT) return null;
  const xmls = cfg.TEST_REPORT.split(',').flatMap((g) => findFiles(wt, g.trim()));
  if (!xmls.length) return null;
  const dj = join(outDir, 'junit');
  mkdirSync(dj, { recursive: true });
  const cases = [];
  for (const x of xmls) {
    copyFileSync(x, join(dj, basename(x)));
    cases.push(...readJUnit(readFileSync(x, 'utf8')));
  }
  return cases;
};
const keyOf = (t) => `${t.classname ?? ''}.${t.name}`;
const planPath = a['plan-file'] || join(outDir, 'plan.md');
const planText = existsSync(planPath) ? readFileSync(planPath, 'utf8') : '';
// AC of the plan that carry a test (not the manual ones).
const testableAcs = [...new Set(planText.split(/\r?\n/)
  .map(acLine).filter(Boolean)
  .filter(([, rest]) => !(/·\s*manual\b/i.test(rest) && !/·\s*tests?\b/i.test(rest))).map(([id]) => id))];
// What TEST gives on the base branch, before this issue. It only runs when something looks wrong, once per base commit.
const baseline = () => {
  const sha = git(`merge-base ${base} ${ref}`, wt).output.trim();
  const file = join(outDir, 'baseline.json');
  const saved = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
  if (saved?.sha === sha) return saved;
  git(`checkout --detach --force ${sha}`, wt);
  const t = step('TEST (base branch)', cfg.TEST);
  const cases = readTests();
  git(`checkout --detach --force ${ref}`, wt);
  const b = { sha, works: t.ok || !!cases?.length, failing: (cases ?? []).filter((c) => c.status === 'fail').map(keyOf) };
  writeFileSync(file, JSON.stringify(b, null, 2));
  return b;
};
const fmt = (t) => `${t.classname ? `${t.classname}.` : ''}${t.name}${t.error ? ` — ${t.error}` : ''}`;
const save = (name, data) => writeFileSync(join(outDir, name), JSON.stringify({ issue, mode, date: new Date().toISOString(), ...data }, null, 2));

// ---------- RED: the new tests must fail and the old ones keep passing ----------
if (mode === 'red') {
  // Everything since the branch left the base: a corrected red is more than one commit.
  const fork = git(`merge-base ${base} HEAD`, wt).output.trim();
  // LINT now, while the tests can still change: once the red is verified they are frozen. Only what it says about the
  // tests (the code comes later), and never a failure: a linter with types also misses the code that is not there yet.
  const lint = step('LINT', cfg.LINT);
  if (!lint.ok) {
    const mine = git(`diff --no-renames --name-only ${fork} HEAD`, wt).output.split(/\r?\n/).filter((p) => p && isTestFile(p)).map((p) => basename(p));
    const about = lint.output.split(/\r?\n/).filter((x) => mine.some((p) => x.includes(p))).map((x) => x.trim().replaceAll(wt, '').slice(-200));
    if (about.length) notes.push('LINT FAILS in the new tests: have it fixed now, before they are frozen (unless it only misses code that does not exist yet):', ...about.slice(0, 3));
  }
  const t = step('TEST', cfg.TEST);
  const cases = readTests();
  const sha = git('rev-parse HEAD', wt).output.trim();
  // A command that never ran is not a red test (e.g. "./test.sh" under cmd.exe on Windows).
  if (!t.ok && ([9009, 127].includes(t.code) || /is not recognized as an internal|no se reconoce como un comando|command not found/i.test(t.output))) {
    failures.push(`The TEST command did not run: ${tail(t.output, 1)[0] || `code ${t.code}`}`);
    if (process.platform === 'win32') failures.push('On Windows, cmd.exe runs it: it needs a .bat, .cmd or .exe.');
    save('results-red.json', { ok: false, sha, tests: [] });
    finish(false);
  }
  if (!cases) {
    if (t.ok) failures.push('The tests pass without code: they prove nothing. Redo the tests for the criteria.');
    else if (!baseline().works) failures.push('TEST does not work on the base branch either: this red proves nothing (missing dependencies or configuration?). Fix that first.');
    else {
      notes.push('Tests do not compile or fail without a JUnit report: valid only if what is missing is what this issue adds. Read why:');
      // Without a report, at least every AC must have a test written in the red commit.
      const plus = git(`diff --unified=0 ${fork} ${sha}`, wt).output.split(/\r?\n/).filter((l) => l.startsWith('+')).join('\n');
      const map = readRedMap(outDir);
      testableAcs.filter((id) => !new RegExp(`AC[-_]?${id.slice(3)}(?!\\d)`, 'i').test(plus)
        && !map.some((m) => m.id === id && m.names.split(/[,;|]/).map((n) => n.trim().replace(/[`"']/g, '')).some((n) => n.length >= 4 && plus.includes(n))))
        .slice(0, 5).forEach((id) => failures.push(`${id} has no test in the red commit.`));
    }
    save('results-red.json', { ok: !failures.length, sha, tests: [] });
    const why = tail(t.output, 400).filter((l) => /error|cannot find|unresolved|not found/i.test(l) && !/Help 1|re-run|For more information|full stack/i.test(l));
    finish(!failures.length, t.ok ? [] : why.length ? why.slice(0, 3) : tail(t.output, 3));
  }
  // New tests = the ones the red adds (their name is in its added lines), whatever the naming
  // convention (Gherkin scenarios, uc01Ac12…). Only if none is found, fall back to the AC in the name.
  const added = git(`diff --unified=0 ${fork} ${sha}`, wt).output.split(/\r?\n/)
    .filter((l) => l.startsWith('+') && !l.startsWith('+++')).join('\n');
  const testName = (c) => String(c.name ?? '').replace(/\[[^\]]*\]$/, '').replace(/\(.*\)$/, '').trim();
  const isNew = (c) => testName(c).length >= 4 && added.includes(testName(c));
  const byCommit = cases.some(isNew);
  const fresh = cases.filter(byCommit ? isNew : (c) => acOfTest(c));
  const failingOld = cases.filter((c) => !fresh.includes(c) && c.status === 'fail');
  const before = failingOld.length ? baseline().failing : [];
  const brokenOld = failingOld.filter((c) => !before.includes(keyOf(c)));
  if (failingOld.length > brokenOld.length) notes.push(`${failingOld.length - brokenOld.length} tests already failed on ${cfg.BASE_BRANCH} before this issue: tell the user.`);
  const gone = git(`diff --no-renames --diff-filter=D --name-only ${base}...HEAD`, wt).output.split(/\r?\n/).filter(Boolean).filter(isTestFile);
  gone.slice(0, 3).forEach((p) => failures.push(`Test file deleted: ${p}`));
  // An old test switched off or emptied by the red commit itself: a warning, because the plan may ask for it.
  const oldTests = git(`diff --no-renames --diff-filter=M --name-only ${base}...HEAD`, wt).output.split(/\r?\n/).filter((p) => p && isTestFile(p) && !planText.includes(basename(p)));
  const count = (ref, p) => (git(`show ${ref}:"${p}"`, wt).output.match(/@(Parameterized)?Test\b|\b(it|test|t)(\.\w+)?\(|\bdef test_|\bfunc Test|Scenario/g) ?? []).length;
  const off = /^\+.*(@Ignore\b|@Disabled\b|\.skip\b|\bskip\s*:|\b(xit|xtest|xdescribe)\(|pytest\.mark\.skip|t\.Skip\()/m;
  const weaker = oldTests.filter((p) => count('HEAD', p) < count(fork, p) || off.test(git(`diff ${fork} HEAD -- "${p}"`, wt).output));
  if (weaker.length) notes.push(`WARNING, show it to the user: the red removes or switches off old tests not named in the plan: ${weaker.slice(0, 3).join(', ')}`);
  if (!fresh.length) failures.push('No new tests found: none of the tests run is added by the red commit (nor has an AC in its name).');
  brokenOld.slice(0, 5).forEach((c) => failures.push(`Existing test broken: ${fmt(c)}`));

  // Red per AC: every AC with a test in the plan has at least one new test, and at least one of them fails.
  // AC of a test: the implementer's RED_MAP (runs/<n>/red-map.txt, "AC-n — test names") or the AC in its name.
  const mapFile = a['map-file'] || join(outDir, 'red-map.txt');
  const map = existsSync(mapFile) ? readFileSync(mapFile, 'utf8').split(/\r?\n/)
    .map((l) => l.match(/\bAC-?(\d+)\b\s*[—–:-]\s*(.*)$/)).filter(Boolean).map(([all, n, names]) => [all, `AC-${n}`, names]) : [];
  const acsOf = (c) => {
    const own = map.filter(([, , names]) => testName(c).length >= 4 && names.includes(testName(c))).map(([, id]) => id);
    return own.length ? own : (acOfTest(c) ? [acOfTest(c)] : []);
  };
  const planAcs = testableAcs;
  const warnings = [];
  if (planAcs.length) {
    for (const id of [...new Set(planAcs)]) {
      const own = fresh.filter((c) => acsOf(c).includes(id));
      if (!own.length) failures.push(`${id} has no test in the red commit.`);
      else if (!own.some((c) => c.status === 'fail')) failures.push(`${id}: its tests pass without code, so they do not prove it. Rewrite them to fail for the right reason (${own.map(testName).slice(0, 3).join(', ')}).`);
      else own.filter((c) => c.status === 'pass').forEach((c) => warnings.push(`Warning: ${id} test passes without code (another of its tests fails): ${testName(c)}`));
    }
    if (map.length) fresh.filter((c) => !acsOf(c).length).slice(0, 3).forEach((c) => failures.push(`Test outside the plan (no AC): ${fmt(c)}`));
  } else {
    notes.push('No plan with AC-n found: every new test must fail.');
    fresh.filter((c) => c.status === 'pass').slice(0, 5).forEach((c) => failures.push(`Passes without code: ${fmt(c)}`));
  }
  const ok = fresh.length > 0 && !failures.length;
  save('results-red.json', { ok, sha, tests: cases });
  finish(ok, ok ? [`Red verified: ${fresh.filter((c) => c.status === 'fail').length} of ${fresh.length} new tests fail, ${cases.length - fresh.length} existing pass. RED_SHA: ${sha}`, ...warnings.slice(0, 3)] : warnings.slice(0, 2));
}

// ---------- GREEN: build, lint, tests (this subtask's), frozen tests, protected paths ----------
if (mode === 'green') {
  const b = step('BUILD', cfg.BUILD);
  if (!b.ok) { failures.push('BUILD fails:', ...tail(b.output, 4)); finish(false); }
  const l = step('LINT', cfg.LINT);
  if (!l.ok) failures.push('LINT fails:', ...tail(l.output, 3));

  const diff = git(`diff --no-renames --name-only ${base}...HEAD`, wt).output.split(/\r?\n/).filter(Boolean);
  writeFileSync(join(outDir, 'diff.patch'), git(`diff ${base}...HEAD`, wt).output);
  const protectedGlobs = cfg.PROTECTED.split(',').map((s) => s.trim()).filter(Boolean);
  diff.filter((p) => matchesGlob(p, protectedGlobs)).slice(0, 3).forEach((p) => failures.push(`Protected path modified: ${p}`));

  if (!diff.length) { failures.push('The branch has no changes: nothing was implemented.'); finish(false); }
  let approvedEdits = false;
  if (a['red-sha']) {
    // Frozen = the test files of the red (all its commits); it may also carry production stubs, which must be filled in.
    const lines = (o) => o.split(/\r?\n/).filter(Boolean);
    const frozen = lines(git(`diff --no-renames --name-only ${base}...${a['red-sha']}`, wt).output).filter(isTestFile);
    // Old tests: deleting one is a failure, changing one is a warning (requirements change), unless the approved plan names the file.
    const hasTests = (p) => /@(Parameterized)?Test\b|\b(it|test|t)(\.\w+)?\(|\bdef test_|\bfunc Test|Scenario/.test(git(`show ${a['red-sha']}:"${p}"`, wt).output);
    const old = lines(git(`diff --no-renames --name-status ${a['red-sha']} HEAD`, wt).output).map((l) => l.split('\t'))
      .filter(([st, p]) => st !== 'A' && isTestFile(p) && !frozen.includes(p) && !planText.includes(basename(p)) && hasTests(p));
    old.filter(([st]) => st === 'D').slice(0, 3).forEach(([, p]) => failures.push(`Old test deleted: ${p}`));
    const edited = old.filter(([st]) => st !== 'D').map(([, p]) => p);
    if (edited.length) notes.push(`WARNING, show it to the user: old tests changed after the red and not named in the plan: ${edited.slice(0, 3).join(', ')}`);
    const touched = git(`diff --no-renames --name-only ${a['red-sha']} HEAD`, wt).output.split(/\r?\n/).filter(Boolean);
    // --approved-sha <sha,sha>: commits whose test edits the USER approved (listed in the report, never silent).
    const approved = String(a['approved-sha'] || '').split(',').map((x) => x.trim()).filter(Boolean)
      .filter((x) => git(`merge-base --is-ancestor ${x} HEAD`, wt).ok && /^test/i.test(git(`log -1 --format=%s ${x}`, wt).output.trim()));
    const allowed = approved.flatMap((x) => git(`show --name-only --pretty=format: ${x}`, wt).output.split(/\r?\n/).filter(Boolean));
    touched.filter((p) => frozen.includes(p) && !allowed.includes(p)).slice(0, 3).forEach((p) => failures.push(`Frozen test modified since red: ${p}`));
    approvedEdits = approved.length > 0;
    if (approved.length) notes.push(`Approved test edits (${approved.map((x) => x.slice(0, 7)).join(', ')}): ${[...new Set(allowed)].map((f) => basename(f)).join(', ')}`);
  } else notes.push('No --red-sha: frozen tests are not checked.');

  const t = step('TEST', cfg.TEST);
  const cases = readTests();
  const required = a.ac ? String(a.ac).split(',').map((s) => s.trim()) : null;
  if (cases) {
    if (!cases.length) failures.push('TEST ran no tests at all.');
    // Every test seen in the red still runs: changing the test command or skipping one is not a way to pass.
    const redRun = join(outDir, 'results-red.json');
    const seen = a['red-sha'] && existsSync(redRun) ? JSON.parse(readFileSync(redRun, 'utf8')) : null;
    if (seen && seen.sha === git(`rev-parse ${a['red-sha']}`, wt).output.trim()) {
      const ran = new Set(cases.filter((c) => c.status !== 'skipped').map(keyOf));
      const lost = seen.tests.filter((c) => c.status !== 'skipped' && !ran.has(keyOf(c)));
      lost.slice(0, 3).forEach((c) => (approvedEdits ? notes : failures).push(`Ran in the red but not now: ${keyOf(c)}`));
    }
    // The AC of a test: the RED_MAP first, then the AC in its name.
    const map = readRedMap(outDir);
    const later = (c) => { const ids = acsOfTest(c, map); return !!required && ids.length > 0 && !ids.some((id) => required.includes(id)); };
    let broken = cases.filter((c) => c.status === 'fail' && !later(c));
    const mine = (c) => acsOfTest(c, map).length > 0;
    if (broken.length && broken.some((c) => !mine(c))) {
      const before = baseline().failing;
      const known = broken.filter((c) => !mine(c) && before.includes(keyOf(c)));
      broken = broken.filter((c) => !known.includes(c));
      if (known.length) notes.push(`${known.length} tests already failed on ${cfg.BASE_BRANCH} before this issue: tell the user (${known.slice(0, 2).map(keyOf).join(', ')}).`);
      // One more run only when every failure is an old test: if it passes now, it is flaky, and that is said out loud.
      if (broken.length && !broken.some(mine)) {
        step('TEST (second run)', cfg.TEST);
        const again = new Set((readTests() ?? []).filter((c) => c.status === 'pass').map(keyOf));
        const flaky = broken.filter((c) => again.has(keyOf(c)));
        broken = broken.filter((c) => !flaky.includes(c));
        if (flaky.length) notes.push(`FLAKY: failed once and passed on a second run, tell the user: ${flaky.slice(0, 3).map(keyOf).join(', ')}`);
      }
    }
    if (!required) {
      const covered = new Set(cases.filter((c) => c.status !== 'skipped').flatMap((c) => acsOfTest(c, map)));
      testableAcs.filter((id) => !covered.has(id)).slice(0, 4).forEach((id) => failures.push(`${id} has a test in the plan and none of the tests run answers to it.`));
    }
    broken.slice(0, 6).forEach((c) => failures.push(`Fails: ${fmt(c)}`));
    if (broken.length > 6) failures.push(`… and ${broken.length - 6} more (see log).`);
    const pending = cases.filter((c) => c.status === 'fail' && later(c)).length;
    if (!t.ok && !cases.some((c) => c.status === 'fail')) failures.push(`TEST ends with code ${t.code} although no test fails in the report:`, ...tail(t.output, 3));
    if (pending) notes.push(`${pending} tests of pending subtasks are still red (expected).`);
    notes.push(`Tests: ${cases.filter((c) => c.status === 'pass').length} pass, ${cases.filter((c) => c.status === 'fail').length} fail, ${cases.filter((c) => c.status === 'skipped').length} skipped.`);
  } else {
    if (!t.ok) failures.push('TEST fails:', ...tail(t.output, 4));
    if (required) notes.push('No JUnit report (TEST_REPORT): cannot split by AC; every test must pass.');
  }
  // SMOKE (optional): starts the real thing and ends with 0 if it answers. Only on the full green.
  if (!required && !failures.length && cfg.SMOKE) {
    const k = step('SMOKE', cfg.SMOKE);
    if (k.ok) notes.push('SMOKE: the app starts and answers.');
    else failures.push('SMOKE fails: the tests pass but the app does not start or answer:', ...tail(k.output, 3));
  } else if (!required && !cfg.SMOKE) notes.push('No SMOKE in ## Factory: nobody has started the real app.');
  const ok = !failures.length;
  save(`results-green${suffix}.json`, { ok, ac: required, tests: cases ?? [], diff });
  if (!required) save('results-green.json', { ok, tests: cases ?? [], diff });
  finish(ok);
}

// ---------- MUTATION: diff only; score and surviving mutants ----------
if (mode === 'mutation') {
  if (!cfg.MUTATION) {
    save('results-mutation.json', { ok: true, skipped: true });
    console.log('VERDICT: OK (mutation skipped: no MUTATION in ## Factory)');
    process.exit(0);
  }
  const m = step('MUTATION', cfg.MUTATION.replaceAll('{base}', base));
  const reports = (cfg.MUTATION_REPORT || '').split(',').flatMap((g) => (g.trim() ? findFiles(wt, g.trim()) : []));
  if (!reports.length) { failures.push('Mutation report not found (MUTATION_REPORT).', ...tail(m.output, 3)); finish(false); }

  const mutants = [];
  const dm = join(outDir, 'mutation');
  mkdirSync(dm, { recursive: true });
  for (const rep of reports) {
    copyFileSync(rep, join(dm, basename(rep)));
    const txt = readFileSync(rep, 'utf8');
    if (rep.endsWith('.xml')) { // PIT
      for (const x of txt.matchAll(/<mutation\b([^>]*)>([\s\S]*?)<\/mutation>/g)) {
        const tag = (n) => (x[2].match(new RegExp(`<${n}>([^<]*)</${n}>`)) || [])[1] ?? '';
        const status = (x[1].match(/status='([^']*)'|status="([^"]*)"/) || []).slice(1).find(Boolean) || '';
        const pkg = tag('mutatedClass').split('.').slice(0, -1).join('/');
        mutants.push({ status, file: `${pkg ? `${pkg}/` : ''}${tag('sourceFile')}`, line: tag('lineNumber'), change: tag('description') || tag('mutator') });
      }
    } else { // Stryker (mutation-testing-report-schema)
      const j = JSON.parse(txt);
      for (const [file, info] of Object.entries(j.files ?? {})) {
        for (const mu of info.mutants ?? []) mutants.push({ status: mu.status, file, line: mu.location?.start?.line ?? '', change: mu.replacement ?? mu.mutatorName });
      }
    }
  }
  const detected = (s) => /^(KILLED|TIMED_OUT|Killed|Timeout)$/.test(s);
  const valid = (s) => !/^(RUN_ERROR|NON_VIABLE|MEMORY_ERROR|CompileError|RuntimeError|Ignored|Pending)$/.test(s);
  const validOnes = mutants.filter((x) => valid(x.status));
  const alive = validOnes.filter((x) => !detected(x.status));
  const score = validOnes.length ? Math.round((100 * (validOnes.length - alive.length)) / validOnes.length) : 100;
  const threshold = Number(cfg.MUTATION_THRESHOLD) || 70;
  writeFileSync(join(dm, 'alive.txt'), alive.map((v) => `${v.file}:${v.line} — ${v.change} (${v.status})`).join('\n'));
  const ok = score >= threshold;
  save('results-mutation.json', { ok, score, threshold, total: validOnes.length, alive });
  notes.push(`Mutation: ${score} % (${validOnes.length - alive.length}/${validOnes.length} detected, threshold ${threshold} %).`);
  if (!ok) alive.slice(0, 8).forEach((v) => failures.push(`Alive: ${v.file}:${v.line} — ${v.change}`));
  finish(ok);
}
