import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const source = fs.readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');
const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const sw = fs.readFileSync(new URL('../src/service-worker.js', import.meta.url), 'utf8');
const manifest = JSON.parse(fs.readFileSync(new URL('../public/manifest.json', import.meta.url), 'utf8'));
const rules = fs.readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8');
const theme = fs.readFileSync(new URL('../src/theme.css', import.meta.url), 'utf8');
const readme = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8');

test('Firebase SDK is bundled from npm, not imported from a CDN', () => {
  assert.match(source, /from "firebase\/app"/);
  assert.match(source, /from "firebase\/auth"/);
  assert.match(source, /from "firebase\/firestore"/);
  assert.doesNotMatch(source, /https:\/\/www\.gstatic\.com\/firebasejs/);
});

test('legacy encrypted backup restore format remains supported', () => {
  assert.match(source, /NOTYPAD_BACKUP_V1/);
  assert.match(source, /unwrapDEKWithSecret\(pendingImportData\.encryption\.mpWrap, mp\)/);
  assert.match(source, /pendingImportData\.encryptedPayload/);
});

test('autosave does not stop merely because note title is blank', () => {
  assert.match(source, /const autoTitle = draft\.title \|\| fallbackTitleFor\(draft\)/);
  assert.doesNotMatch(source, /if \(!draft\.title\) \{\s*updateStatusIndicator\("Title needed"\);\s*return;/);
});

test('PWA worker is generated with a complete precache list', () => {
  assert.match(source, /serviceWorker\.register\("\.\/service-worker\.js"/);
  assert.match(sw, /__PRECACHE_URLS__/);
  assert.match(sw, /cache\.addAll\(requests\)/);
  assert.equal(manifest.start_url, './');
});

test('rules deny everything outside the intended vault path', () => {
  assert.match(rules, /match \/vault\/main/);
  assert.match(rules, /allow delete: if false/);
  assert.match(rules, /match \/\{document=\*\*\}/);
  assert.match(rules, /allow read, write: if false/);
});

test('local durability safeguards and strict verified-email UX are present', () => {
  assert.match(source, /const AUTOSAVE_DEBOUNCE_MS = 180/);
  assert.match(source, /scheduleLocalSaveRetry/);
  assert.match(source, /localSaveDirty/);
  assert.match(source, /user\.emailVerified !== true/);
  assert.doesNotMatch(source, /deleteUser\(/);
});

test('Diction light/dark palette and existing two-state toggle are wired', () => {
  for (const token of ['#FFFFFF', '#F4F4F5', '#E9E9EB', '#E4E4E7', '#D1D1D6', '#101012', '#6F6F78', '#1F9D55', '#D64545', '#0C0C0E', '#161618', '#1F1F23', '#26262B', '#35353B', '#F2F2F4', '#97979F', '#4EC98A', '#EB6B6B']) assert.ok(theme.includes(token), `missing theme token ${token}`);
  assert.match(source, /window\.toggleTheme/);
  assert.equal(manifest.theme_color, '#0C0C0E');
  assert.match(theme, /box-shadow: none !important/);
});

test('UI copy is concise while essential safety/recovery text remains', () => {
  for (const removed of ['For quick PIN entry next time on this device', 'Restore notes or permanently delete them', 'Deleted notes will appear here before permanent removal', 'Validate &amp; safely restore encrypted backup', 'Vault abhi lock karo (PIN se khulega)']) {
    assert.ok(!html.includes(removed), `redundant copy should be removed: ${removed}`);
  }
  assert.match(html, /Forgot PIN\? Unlock with Master Password/);
  assert.match(html, /This encrypted note will be permanently destroyed/);
  assert.match(html, /Idle ya background me jane par PIN maange/);
});

test('README documents the app architecture, formats and maintenance flow', () => {
  for (const topic of ['App logic map', 'NOTYPAD_V1', 'NOTYPAD_BACKUP_V1', 'syncCloudTask', 'Firebase rules', 'npm run build']) {
    assert.ok(readme.includes(topic), `README should explain ${topic}`);
  }
});

test('generated worker precache entries all resolve in dist when a build is present', (t) => {
  const path = new URL('../dist/service-worker.js', import.meta.url);
  if (!fs.existsSync(path)) return t.skip('run npm run build first');
  const builtWorker = fs.readFileSync(path, 'utf8');
  const match = builtWorker.match(/const PRECACHE_URLS = (\[.*?\]);/);
  assert.ok(match, 'worker should contain a generated precache list');
  const urls = JSON.parse(match[1]);
  for (const url of urls) {
    const relative = url === './' ? 'index.html' : url.replace(/^\.\//, '');
    assert.ok(fs.existsSync(new URL(`../dist/${relative}`, import.meta.url)), `${url} should be in dist`);
  }
});
