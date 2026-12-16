import * as esbuild from 'esbuild';
import { mkdirSync, copyFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.join(dir, 'dist');
mkdirSync(distDir, { recursive: true });
copyFileSync(path.join(dir, 'index.html'), path.join(distDir, 'index.html'));

const watch = process.argv.includes('--watch');
const options = {
  entryPoints: [path.join(dir, 'src', 'main.tsx')],
  bundle: true,
  outfile: path.join(distDir, 'app.js'),
  format: 'esm',
  jsx: 'automatic',
  sourcemap: true,
  minify: !watch,
  define: {
    'process.env.NODE_ENV': JSON.stringify(watch ? 'development' : 'production'),
  },
};

if (watch) {
  const ctx = await esbuild.context(options);
  await ctx.watch();
  console.log('Watching UI bundle...');
} else {
  await esbuild.build(options);
}
