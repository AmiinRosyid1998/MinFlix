// Build script for CineDock: bundles the extension host and the webview UI.
const esbuild = require('esbuild');

const watch = process.argv.includes('--watch');
const prod = process.argv.includes('--production');

/** @type {import('esbuild').BuildOptions} */
const common = {
  bundle: true,
  sourcemap: !prod,
  minify: prod,
  logLevel: 'info',
  target: ['es2022'],
};

async function main() {
  // 1) Extension host (Node)
  const host = await esbuild.context({
    ...common,
    entryPoints: ['src/extension.ts'],
    outfile: 'dist/extension.js',
    platform: 'node',
    format: 'cjs',
    // ws pulls in two OPTIONAL native speedups; they're wrapped in try/catch at
    // runtime, so leave the requires unresolved rather than bundling them.
    external: ['vscode', 'bufferutil', 'utf-8-validate'],
  });

  // 2) Webview UI (browser). Importing styles.css emits dist/webview.css.
  const web = await esbuild.context({
    ...common,
    entryPoints: ['src/webview/main.ts'],
    outfile: 'dist/webview.js',
    platform: 'browser',
    format: 'iife',
  });

  if (watch) {
    await host.watch();
    await web.watch();
    console.log('[minflix] watching...');
  } else {
    await host.rebuild();
    await web.rebuild();
    await host.dispose();
    await web.dispose();
    console.log('[minflix] build complete.');
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
