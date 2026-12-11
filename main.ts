// Token Radar entrypoint (Node 22, standard library only).
//
// Reads the sealed snapshot, scores every pre-token protocol with the
// radar-2 model in lib/radar.ts, writes the ranked board to
// /output/board.json and the dashboard's data to /output/data.js, copies
// dashboard/ to /output, decodes the screenshots (stored in this repository
// as base64 text, because the push route takes text only) into
// /output/screenshots/ as real PNG files, and writes /output/dossier.json
// with the vendored make.fun library in vendor/makefun-board.ts.
//
// Outside the grader's container, MAKEFUN_OUTPUT_DIR stands in for /output:
//   mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input ../input/snapshot.json

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardIssue, buildRadar, dataScript, parseSnapshot } from './lib/radar.ts';
import { buildDossier } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));

/** The scorer's own caps: the text cap shapes the bytes, the rest refuse. */
const TEXT_MAX_BYTES = 65_536;
const SCREENSHOT_CAPS = { max: 4, max_bytes: 524_288 };
const IMAGE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

/** --name <value> out of the arguments, or the fallback. */
function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const withEquals = process.argv.find((a) => a.startsWith(`--${name}=`));
  return withEquals === undefined ? fallback : withEquals.slice(name.length + 3);
}

const inputArg = arg('input', '/input');
const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(inputFile)) {
  process.stderr.write(`token radar: no snapshot at ${inputFile}: pass --input <snapshot.json|directory> or mount the sealed /input\n`);
  process.exit(2);
}
const out = arg('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

const snapshot = parseSnapshot(readFileSync(inputFile, 'utf8'));
const { board, radar } = buildRadar(snapshot);
const issue = boardIssue(board, snapshot);
if (issue !== null) {
  process.stderr.write(`token radar: the model wrote a board the gate refuses: ${issue}\n`);
  process.exit(1);
}

mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'board.json'), `${JSON.stringify({ rows: board })}\n`);
writeFileSync(join(out, 'data.js'), dataScript(radar));

/** Copy one directory's regular files into `to`, skipping names that start with a dot. */
function copyFiles(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const copied: string[] = [];
  for (const name of readdirSync(from)) {
    if (name.startsWith('.')) continue;
    const path = join(from, name);
    if (!statSync(path).isFile()) continue;
    copyFileSync(path, join(to, name));
    copied.push(name);
  }
  return copied;
}

copyFiles(join(here, 'dashboard'), join(out, 'dashboard'));

/** Decode one base64 screenshot file into PNG bytes, refused unless it is a whole PNG inside the cap. */
function decodePngScreenshot(name: string, path: string): Buffer {
  const text = readFileSync(path, 'utf8').replace(/\s+/g, '');
  const bytes = Buffer.from(text, 'base64');
  if (bytes.length === 0 || bytes.length > SCREENSHOT_CAPS.max_bytes) {
    process.stderr.write(`token radar: screenshots/${name} decodes to ${bytes.length} bytes, outside 1..${SCREENSHOT_CAPS.max_bytes}\n`);
    process.exit(1);
  }
  // A decoded screenshot must be a whole PNG: the 8-byte signature, else the dossier would refuse it later.
  const pngMagic = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (!pngMagic.every((b, i) => bytes[i] === b)) {
    process.stderr.write(`token radar: screenshots/${name} does not decode to a PNG\n`);
    process.exit(1);
  }
  return bytes;
}

/** The dashboard's files, refused unless they fit the gate's file count and byte cap. */
function checkDashboardSize(dir: string): void {
  let files = 0;
  let bytes = 0;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (!statSync(path).isFile()) continue;
    files += 1;
    bytes += statSync(path).size;
  }
  if (files > 400 || bytes > 4_194_304) {
    process.stderr.write(`token radar: dashboard/ holds ${files} files, ${bytes} bytes: the gate takes at most 400 files and 4 MiB\n`);
    process.exit(1);
  }
}

/**
 * Screenshots reach /output as real PNG files. The repository stores them as
 * base64 text (screenshots/1-board.png.b64 and friends) because the push
 * route takes UTF-8 text only; a plain .png in screenshots/ is copied
 * through unchanged, so a local run can use files straight from the browser.
 * Either way the dossier is built from the decoded PNGs in /output.
 */
function writeScreenshots(): string[] {
  const from = join(here, 'screenshots');
  const to = join(out, 'screenshots');
  if (!existsSync(from)) {
    process.stderr.write('token radar: no screenshots/ directory in the repository\n');
    process.exit(1);
  }
  mkdirSync(to, { recursive: true });
  const written: string[] = [];
  for (const name of readdirSync(from).sort()) {
    if (name.startsWith('.')) continue;
    const path = join(from, name);
    if (!statSync(path).isFile()) continue;
    if (name.endsWith('.png.b64')) {
      const pngName = name.slice(0, -4);
      if (!IMAGE_NAME.test(pngName)) {
        process.stderr.write(`token radar: screenshots/${pngName}: a name is letters, digits and . _ -, 1 to 128 characters\n`);
        process.exit(1);
      }
      writeFileSync(join(to, pngName), decodePngScreenshot(name, path));
      written.push(pngName);
    } else if (name.endsWith('.png') || name.endsWith('.jpg') || name.endsWith('.jpeg')) {
      if (!IMAGE_NAME.test(name)) {
        process.stderr.write(`token radar: screenshots/${name}: a name is letters, digits and . _ -, 1 to 128 characters\n`);
        process.exit(1);
      }
      copyFileSync(path, join(to, name));
      written.push(name);
    }
    // Any other file in screenshots/ (a note, a checksum) is not an image and is left behind.
  }
  return written.sort();
}

const shots = writeScreenshots();
if (shots.length < 3) {
  process.stderr.write(`token radar: screenshots/ holds ${shots.length} image${shots.length === 1 ? '' : 's'}: hand in 3, the board, a detail view and a filtered view\n`);
  process.exit(1);
}
if (shots.length > SCREENSHOT_CAPS.max) {
  process.stderr.write(`token radar: screenshots/ holds ${shots.length} images, over the ${SCREENSHOT_CAPS.max} the gate takes\n`);
  process.exit(1);
}

// The dashboard is checked before the dossier is built, so a size failure names the dashboard, not the dossier.
checkDashboardSize(join(out, 'dashboard'));

// The dossier is written last: the scorer rebuilds it from this /output and compares bytes.
writeFileSync(
  join(out, 'dossier.json'),
  buildDossier(out, { text_max_bytes: TEXT_MAX_BYTES, screenshots: SCREENSHOT_CAPS, dashboard: { max_files: 400, max_bytes: 4_194_304 } }),
);

process.stdout.write(
  `token radar: ${snapshot.protocols.length} protocols, ${snapshot.watchlist.length} on the watchlist, ${board.length} rows scored (${radar.early_size} early, ${radar.live_size} live set aside)\n` +
    `token radar: wrote ${join(out, 'board.json')}, ${join(out, 'data.js')}, ${join(out, 'dashboard')} (3 files), ${join(out, 'screenshots')} (${shots.length} images: ${shots.join(', ')}) and ${join(out, 'dossier.json')}\n`,
);
