#!/usr/bin/env bun
import { resolve } from 'node:path';

const root = import.meta.dir;
const repoRoot = resolve(root, '..');

const entries: Array<{ entry: string; output: string; node?: boolean }> = [
  { entry: 'panel/main.ts', output: 'panel/main.js' },
  { entry: 'background/main.ts', output: 'background/main.js' },
  { entry: 'status/main.ts', output: 'status/main.js' },
  { entry: 'service/main.ts', output: 'service/main.js', node: true },
];

const bundleScript = resolve(root, 'bundle-entry.ts');

console.log('Building all entries...\n');

let failed = false;

for (const { entry, output, node } of entries) {
  const entryPath = resolve(repoRoot, entry);
  const outputPath = resolve(repoRoot, output);

  process.stdout.write(`  ${entry} → ${output} ... `);
  try {
    const args = [bundleScript];
    if (node) args.push('--node');
    args.push(entryPath, outputPath);

    const proc = Bun.spawn(['bun', ...args], {
      cwd: repoRoot,
      stdout: 'pipe',
      stderr: 'pipe',
    });

    const exitCode = await proc.exited;
    if (exitCode === 0) {
      console.log('✓');
    } else {
      const stderr = await new Response(proc.stderr).text();
      console.log('✗');
      console.error(`    ${stderr.trim()}`);
      failed = true;
    }
  } catch (error) {
    console.log('✗');
    console.error(`    ${error}`);
    failed = true;
  }
}

console.log(failed ? '\nBuild completed with errors.' : '\nAll builds succeeded.');
process.exit(failed ? 1 : 0);
