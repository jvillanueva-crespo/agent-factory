#!/usr/bin/env node
// The last /code-review of a factory branch must cover its last commit: a fix is reviewed too.
// PostToolUse (Skill): notes which commit each /code-review of a factory/issue-<n> branch looked at, in the git directory.
// PreToolUse (Bash, PowerShell, Agent): if the branch changed after its last review, it stops the PR draft (pr-opener),
// `gh pr create` and `gh pr comment`. A branch without any review is not stopped.
// For a review the user ran by hand: node .claude/hooks/review-gate.mjs --record <n>
import { execFileSync, execSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const BRANCH = /factory\/issue-(\d+)/;
let cwd = process.cwd();
const sh = (cmd, ...args) => { try { return execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; } };
const commit = (ref) => sh('git', 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`);
const headOf = (n) => commit(`refs/heads/factory/issue-${n}`) || commit(`refs/remotes/origin/factory/issue-${n}`);
const file = () => resolve(cwd, sh('git', 'rev-parse', '--git-common-dir') || '.git', 'factory-reviews.json');
const read = () => { try { return JSON.parse(readFileSync(file(), 'utf8')); } catch { return {}; } };
const record = (n, sha, pr) => {
  if (!n || !sha) return;
  const all = read();
  all[n] = { sha, pr: pr ?? all[n]?.pr ?? null };
  if (existsSync(dirname(file()))) writeFileSync(file(), JSON.stringify(all, null, 1));
};

if (process.argv[2] === '--record') {
  record(process.argv[3], headOf(process.argv[3]));
  console.log(`Review of factory/issue-${process.argv[3]} recorded by hand.`);
  process.exit(0);
}

let raw = '';
process.stdin.on('data', (c) => (raw += c));
process.stdin.on('end', () => {
  let ev;
  try { ev = JSON.parse(raw); } catch { process.exit(0); }
  cwd = ev.cwd || cwd;
  const t = ev.tool_input ?? {};

  if (ev.hook_event_name === 'PostToolUse') {
    if (!/(^|:)code-review$/.test(t.skill ?? '')) process.exit(0);
    const args = String(t.args ?? '');
    const pr = args.match(/\/pull\/(\d+)/)?.[1] ?? args.match(/(?:^|\s)#?(\d+)(?=\s|$)/)?.[1];
    if (pr) {
      let info = {};
      try { info = JSON.parse(execSync(`gh pr view ${pr} --json headRefName,headRefOid`, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })); } catch { /* no gh or no PR: nothing is noted */ }
      const n = info.headRefName?.match(BRANCH)?.[1];
      record(n, info.headRefOid || headOf(n), pr);
    } else {
      const named = args.match(BRANCH)?.[1];
      const here = sh('git', 'branch', '--show-current').match(BRANCH)?.[1];
      record(named ?? here, named ? headOf(named) : commit('HEAD'));
    }
    process.exit(0);
  }

  const cmd = String(t.command ?? '');
  if (/review-gate\.mjs["']?\s+--record/.test(cmd)) {
    console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: 'This records a code review by hand: confirm that you ran it on the last commit.' } }));
    process.exit(0);
  }
  const all = read();
  let n;
  if (t.subagent_type === 'pr-opener') n = `${t.prompt ?? ''}`.match(BRANCH)?.[1] ?? `${t.description ?? ''} ${t.prompt ?? ''}`.match(/(?:#|issue\W{0,3})(\d+)/i)?.[1];
  else if (/\bgh\s+pr\s+create\b/.test(cmd)) n = cmd.match(BRANCH)?.[1] ?? sh('git', 'branch', '--show-current').match(BRANCH)?.[1];
  else if (/\bgh\s+pr\s+comment\b/.test(cmd)) {
    const pr = cmd.match(/\bgh\s+pr\s+comment\s+(?:\S*\/pull\/)?["']?(\d+)/)?.[1];
    n = Object.keys(all).find((k) => pr && all[k].pr === pr);
  }
  const seen = all[n]?.sha;
  const now = seen && headOf(n);
  const tree = (sha) => sh('git', 'rev-parse', `${sha}^{tree}`);
  if (!now || now === seen || tree(now) === tree(seen)) process.exit(0);
  process.stderr.write(`BLOCKED by the factory: factory/issue-${n} was reviewed at ${seen.slice(0, 8)} and has changed since (${now.slice(0, 8)}). Run /code-review again on the last commit, then retry. Only if the user ran it by hand: node .claude/hooks/review-gate.mjs --record ${n}\n`);
  process.exit(2);
});
