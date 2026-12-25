#!/usr/bin/env node
// Renames the workspace package scope `@spot/…` to `@idlezero/…` in every tracked text file (OSS-P2-005, wave 2).
//
//   node scripts/rename-package-scope.mjs           rewrite the files, print what changed
//   node scripts/rename-package-scope.mjs --check   change nothing; exit 1 when an old name is left
//
// Safe to run again: a branch that was written before the rename is brought over by merging `develop` and running
// this once more, then `yarn install` (the lock file and the links under node_modules carry the scope too).
//
// `@spot/` is only ever the package scope. Host names such as `1@spot-event-broker` have no slash and stay.
// Not touched, on purpose: historical records (plan rule R5) and two live files other sessions edit.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const OLD = '@spot/';
const NEW = '@idlezero/';
const KEEP = ['process', 'design', '.agents', '.claude/settings.local.json', 'PLAN.md', 'STATUS.md',
  'scripts/rename-package-scope.mjs'];

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const check = process.argv.includes('--check');
const git = (...args) => {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  } catch (err) {
    if (err.status === 1) return ''; // git grep: no match
    throw err;
  }
};

// -I skips binary files; -z keeps unusual file names whole.
const files = git('grep', '-lIzF', OLD, '--', '.', ...KEEP.map(p => `:(exclude)${p}`)).split('\0').filter(Boolean);
let places = 0;
for (const file of files) {
  const before = readFileSync(join(root, file), 'utf8');
  const count = before.split(OLD).length - 1;
  places += count;
  if (check) console.log(`${file}: ${count}`);
  else writeFileSync(join(root, file), before.split(OLD).join(NEW));
}
console.log(`rename-package-scope: ${places} place(s) in ${files.length} file(s) ${check ? 'still carry' : 'changed from'} ${OLD}`);
process.exit(check && places > 0 ? 1 : 0);
