#!/usr/bin/env bun
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const usage = 'Usage: bundle-entry [--node] <entry.ts> <outfile.js>';

const args = process.argv.slice(2);
const nodeTarget = args.includes('--node');
const [entry, outfile] = args.filter((arg) => arg !== '--node');
if (!entry || !outfile) {
  console.error(usage);
  process.exit(1);
}

const bun = globalThis.Bun;
if (!bun?.build) {
  console.error('This bundle command needs Bun.');
  process.exit(1);
}

const result = await bun.build({
  entrypoints: [resolve(entry)],
  format: nodeTarget ? 'esm' : 'iife',
  target: nodeTarget ? 'node' : 'browser',
  minify: !nodeTarget,
  // `write` is a real runtime option but is missing from @types/bun's BuildConfig.
  // @ts-expect-error -- keep write:false so the artifact is returned, not written twice.
  write: false,
});

if (!result.success) {
  const message = result.logs.map((log) => log.message).join('\n');
  console.error(message || 'Guest script build failed');
  process.exit(1);
}

const artifact = result.outputs[0];
if (!artifact) {
  console.error('Guest script build produced no output');
  process.exit(1);
}

await writeFile(resolve(outfile), await artifact.text());
console.log(`Bundled: ${entry} → ${outfile}`);
