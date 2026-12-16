import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const entryFile = path.join(rootDir, 'src', 'main.js');
const outFile = path.join(rootDir, 'userscript', 'twitch-adblock.user.js');

const USERSCRIPT_HEADER = `// ==UserScript==
// @name         Twitch Adblock
// @namespace    https://github.com/PlugPlayStudio/twitch-adblock
// @version      2.0.0
// @description  Blocks Twitch pre-roll and mid-roll ads via optional manifest proxy, local multi-profile waterfall, strict segment filtering, and quality forcelock.
// @author       PlugPlayStudio
// @match        *://*.twitch.tv/*
// @run-at       document-start
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @connect      *
// @license      MIT
// ==/UserScript==
`;

const isWatch = process.argv.includes('--watch');

fs.mkdirSync(path.dirname(outFile), { recursive: true });

const buildOptions = {
  entryPoints: [entryFile],
  outfile: outFile,
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['es2022'],
  minify: false,
  legalComments: 'none',
  banner: {
    js: USERSCRIPT_HEADER,
  },
};

if (isWatch) {
  const ctx = await esbuild.context(buildOptions);
  await ctx.watch();
  console.log(`[Build] Watching ${entryFile} -> ${outFile}`);
} else {
  await esbuild.build(buildOptions);
  const stats = fs.statSync(outFile);
  const kb = (stats.size / 1024).toFixed(2);
  console.log(`[Build] Built ${outFile} (${kb} KB)`);
}
