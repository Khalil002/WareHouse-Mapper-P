// Rebuilds public/vendor/three.min.js from the three package (dev dependency).
import { build } from 'esbuild';
import { readFileSync } from 'node:fs';

const { version } = JSON.parse(readFileSync(new URL('../node_modules/three/package.json', import.meta.url)));
await build({
  entryPoints: [new URL('./vendor-three.js', import.meta.url).pathname],
  bundle: true,
  format: 'esm',
  minify: true,
  target: 'es2020',
  legalComments: 'none',
  banner: { js: `/* three.js r${version.split('.')[1]} subset + OrbitControls | MIT License | Copyright 2010-2026 three.js authors */` },
  outfile: new URL('../public/vendor/three.min.js', import.meta.url).pathname,
});
console.log(`Built public/vendor/three.min.js from three@${version}`);
