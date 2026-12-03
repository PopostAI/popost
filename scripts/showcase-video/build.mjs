import { build } from 'esbuild';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [manifest, destination] = process.argv.slice(2);
if (!manifest || !destination) throw new Error('Usage: node scripts/showcase-video/build.mjs CASES.json OUTPUT');
const here = dirname(fileURLToPath(import.meta.url));
const output = resolve(destination);
const temporary = await mkdtemp(join(here, '../../node_modules/.showcase-video-'));
try {
  const prepare = join(temporary, 'prepare.mjs');
  await build({
    entryPoints: [join(here, 'prepare.ts')], outfile: prepare, bundle: true,
    platform: 'node', format: 'esm', packages: 'external',
  });
  const generator = await import(pathToFileURL(prepare).href);
  await generator.prepare(output, JSON.parse(await readFile(manifest, 'utf8')));
} finally {
  await rm(temporary, { recursive: true, force: true });
}

const browser = await build({
  entryPoints: [join(here, 'host.ts')], outfile: join(output, 'host.js'), bundle: true,
  platform: 'browser', format: 'esm', target: 'es2022', minify: true, metafile: true,
  inject: [join(here, 'utf8.ts')],
  define: { 'Buffer.byteLength': 'utf8ByteLength' },
  plugins: [{
    name: 'separate-node-utilities',
    setup(builder) {
      builder.onResolve({ filter: /^node:/ }, ({ path }) => ({ path, external: true, sideEffects: false }));
    },
  }],
});
if (Object.values(browser.metafile.outputs).some((file) => file.imports.some((item) => item.external && item.path !== '../studio.js'))) {
  throw new Error('The browser Studio host retained a Node dependency');
}
