import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import crypto from 'node:crypto';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const entryFile = path.join(rootDir, 'src', 'main.js');
const isWatch = process.argv.includes('--watch');
const isBeta = process.argv.includes('--beta');
const outFile = path.join(
  rootDir,
  'userscript',
  isBeta ? 'twitch-adblock-beta.user.js' : 'twitch-adblock.user.js'
);
const metaOutFile = path.join(
  rootDir,
  'userscript',
  isBeta ? 'twitch-adblock-beta.meta.js' : 'twitch-adblock.meta.js'
);
const appVersion = isBeta ? '2.1.0-beta.1' : '2.1.0';
const releaseChannel = isBeta ? 'beta' : 'dev';

const USERSCRIPT_HEADER = isBeta
  ? `// ==UserScript==
// @name         Twitch Adblock (Beta - Diagnostics)
// @namespace    https://github.com/PlugPlayStudio/twitch-adblock/beta
// @version      2.1.0-beta.1
// @description  [DIAGNOSTIC BETA] Experimental diagnostic build of PlugPlayStudio Twitch Adblock for collecting sanitized playback & ad-handling bug reports. Do NOT run alongside regular v2.0.2.
// @author       PlugPlayStudio
// @match        *://*.twitch.tv/*
// @run-at       document-start
// @updateURL    https://raw.githubusercontent.com/PlugPlayStudio/twitch-adblock/beta/userscript/twitch-adblock-beta.meta.js
// @downloadURL  https://raw.githubusercontent.com/PlugPlayStudio/twitch-adblock/beta/userscript/twitch-adblock-beta.user.js
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @connect      *
// @license      MIT
// ==/UserScript==
`
  : `// ==UserScript==
// @name         Twitch Adblock
// @namespace    https://github.com/PlugPlayStudio/twitch-adblock
// @version      2.1.0
// @description  Blocks Twitch pre-roll and mid-roll ads via optional manifest proxy, local multi-profile waterfall, strict segment filtering, and quality forcelock.
// @author       PlugPlayStudio
// @match        *://*.twitch.tv/*
// @run-at       document-start
// @updateURL    https://raw.githubusercontent.com/PlugPlayStudio/twitch-adblock/main/userscript/twitch-adblock.meta.js
// @downloadURL  https://raw.githubusercontent.com/PlugPlayStudio/twitch-adblock/main/userscript/twitch-adblock.user.js
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @grant        GM_removeValueChangeListener
// @grant        GM_xmlhttpRequest
// @connect      *
// @license      MIT
// ==/UserScript==
`;

function collectSourceFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap((entry) => {
    const fullPath = path.join(dir, entry.name);
    return entry.isDirectory() ? collectSourceFiles(fullPath) : entry.isFile() && entry.name.endsWith('.js') ? [fullPath] : [];
  });
}

const buildHash = crypto.createHash('sha256');
for (const sourcePath of collectSourceFiles(path.join(rootDir, 'src'))) {
  buildHash.update(path.relative(rootDir, sourcePath).replaceAll(path.sep, '/') + '\0');
  buildHash.update(fs.readFileSync(sourcePath));
  buildHash.update('\0');
}
const buildId = buildHash.digest('hex').slice(0, 16);

fs.mkdirSync(path.dirname(outFile), { recursive: true });

const buildOptions = {
  entryPoints: [entryFile],
  outfile: outFile,
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['es2022'],
  define: {
    __BUILD_ID__: JSON.stringify(buildId),
    __APP_VERSION__: JSON.stringify(appVersion),
    __RELEASE_CHANNEL__: JSON.stringify(releaseChannel),
  },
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
  if (metaOutFile) {
    fs.writeFileSync(metaOutFile, USERSCRIPT_HEADER, 'utf8');
  }
  const stats = fs.statSync(outFile);
  const kb = (stats.size / 1024).toFixed(2);
  console.log(`[Build] Built ${outFile} (${kb} KB, version=${appVersion}, buildId=${buildId})`);
}
