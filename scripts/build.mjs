#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const uiDir = path.join(root, 'ui');
const distDir = path.join(root, 'dist');

fs.mkdirSync(distDir, { recursive: true });

const result = await esbuild.build({
  entryPoints: [path.join(uiDir, 'app.ts')],
  bundle: true,
  format: 'iife',
  target: ['es2022'],
  charset: 'utf8',
  minify: true,
  write: false,
  sourcemap: false,
  define: {
    'process.env.NODE_ENV': '"production"',
  },
  plugins: [{
    name: 'monitor-locales',
    setup(build) {
      // ext-apps 1.7.5 imports the whole Zod namespace, including a dynamic
      // import used only for JSON Schema conversion. Expose the same helpers
      // statically so esbuild can drop unused validators and the JIT compiler.
      build.onLoad({ filter: /[\\/]ext-apps[\\/]dist[\\/]src[\\/]app\.js$/ }, ({ path: file }) => ({
        contents: "import { toJSONSchema as appToJSONSchema } from 'zod/v4';\n" +
          fs.readFileSync(file, 'utf8')
            .replaceAll(/import\{z as (\w+)\}from"zod\/v4"/g, 'import * as $1 from "zod/v4"')
            .replace('import("zod/v4")', 'Promise.resolve({z:{toJSONSchema:appToJSONSchema}})'),
      }));
      // The public App entry shares Zod with our schema. Only the two UI
      // languages need diagnostic dictionaries in the offline browser bundle.
      build.onLoad({ filter: /[\\/]zod[\\/]v4[\\/]locales[\\/]index\.js$/ }, ({ path: file }) => ({
        contents: "export { default as en } from './en.js'; export { default as zhCN } from './zh-CN.js';",
        resolveDir: path.dirname(file),
      }));
    },
  }],
});

const jsBundle = result.outputFiles[0].text;
const cssRaw = fs.readFileSync(path.join(uiDir, 'styles.css'), 'utf8');
const template = fs.readFileSync(path.join(uiDir, 'template.html'), 'utf8').replace(/\r\n?/g, '\n');

// Escape closing script tags safely inside inline script
const safeJs = jsBundle.replace(/<\/script>/gi, '<\\/script>');
const css = await esbuild.transform(cssRaw, { loader: 'css', minify: true, charset: 'utf8' });
const safeCss = css.code.replace(/<\/style>/gi, '<\\/style>');

const html = template
  .replace('/*__INLINE_CSS__*/', () => safeCss)
  .replace('/*__INLINE_JS__*/', () => safeJs);

const outPath = path.join(distDir, 'ui.html');
const bytes = Buffer.byteLength(html, 'utf8');
if (bytes >= 300 * 1024) throw new Error(`UI bundle exceeds 300 KiB (${bytes} bytes)`);
fs.writeFileSync(outPath, html, 'utf8');

console.log(`Built ${outPath} (${(bytes / 1024).toFixed(1)} KiB)`);
