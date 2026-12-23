#!/usr/bin/env node
// Test-only stand-in for a headless `vibe --prompt`, run by the real Vibe adapter in live tests.
// Never used at runtime.
//
// It edits files, then tries to commit them. As Vibe does since 2.11.1, it denies that shell
// command unless it runs with --auto-approve, says so on stderr, and still exits 0.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const argv = process.argv.slice(2);
if (!argv.includes('--prompt')) {
  process.stderr.write('fake vibe: expected --prompt\n');
  process.exit(2);
}
readFileSync(0, 'utf8');
if (!argv.includes('--trust')) {
  process.stderr.write(`Warning: ${process.cwd()} is not trusted; project configuration (AGENTS.md) will be ignored. Re-run with --trust to trust this folder temporarily.\n`);
}
mkdirSync('src/new dir', { recursive: true });
writeFileSync('README.md', '# widgets\n\nedited by vibe\n');
for (let i = 1; i <= 7; i++) writeFileSync(`src/new dir/file ${i}.ts`, `export const n = ${i};\n`);
if (argv.includes('--auto-approve')) {
  execFileSync('git', ['add', '-A'], { stdio: 'ignore' });
  execFileSync('git', ['commit', '--quiet', '-m', 'Add the widget with Vibe'], { stdio: 'ignore' });
} else {
  process.stderr.write('Tool call denied: file_system.bash (needs approval, which a headless run cannot give)\n');
}
process.stdout.write('Done.\n');
