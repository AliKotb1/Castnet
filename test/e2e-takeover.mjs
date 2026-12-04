// End-to-end test of download takeover: real Chrome + the extension + a headless test instance of
// Castnet (own folder and settings, never your real list). Every download should go to Castnet,
// except ones only the browser can finish, which must still complete in the browser.
//   node test/e2e-takeover.mjs <scratch-dir>      (test server must run on :8765)
import { createRequire } from 'node:module';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const require = createRequire(import.meta.url);
const { chromium } = (() => {
  try { return require('playwright-core'); } catch {}
  return require(path.join(execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim(), 'playwright-core'));
})();

const scratch = path.resolve(process.argv[2]);
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const app = path.join(root, 'dist/Castnet.app/Contents/MacOS');
const EXT_ID = 'jninbfcnkkcefbjldiiiogbajkeohemb';
const home = path.join(scratch, 'apphome-takeover');
const profile = path.join(scratch, 'chrome-takeover');
const browserDownloads = path.join(scratch, 'browser-downloads');
const media = path.join(scratch, 'media');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (ok, label) => { console.log(`  ${ok ? '✓' : '✗'} ${label}`); if (!ok) failures++; };
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

for (const d of [home, profile, browserDownloads]) fs.rmSync(d, { recursive: true, force: true });
fs.mkdirSync(path.join(home, 'Downloads'), { recursive: true });
fs.mkdirSync(browserDownloads, { recursive: true });
const settings = JSON.stringify({ downloadDirectory: path.join(home, 'Downloads'), showDownloadInfoDialog: false,
  showProgressDialog: false, showCompleteDialog: false });
execFileSync('defaults', ['write', 'app.castnet.mac.test', 'CastnetSettings', '-data', Buffer.from(settings).toString('hex')]);
const env = { ...process.env, CASTNET_HOME: home, CASTNET_HEADLESS: '1' };
const appProc = spawn(path.join(app, 'Castnet'), [], { env, stdio: 'ignore' });
function appCall(message) {
  const msg = Buffer.from(JSON.stringify(message));
  const len = Buffer.alloc(4); len.writeUInt32LE(msg.length);
  const out = execFileSync(path.join(app, 'castnet-host'), { input: Buffer.concat([len, msg]), env });
  return JSON.parse(out.subarray(4, 4 + out.readUInt32LE(0)).toString());
}
const appItems = () => appCall({ type: 'list' }).items || [];
let up = false;
for (let i = 0; i < 60 && !up; i++) { await sleep(250); try { up = Array.isArray(appCall({ type: 'list' }).items); } catch { /* not yet */ } }
check(up, 'test instance of Castnet is running');

fs.mkdirSync(path.join(profile, 'NativeMessagingHosts'), { recursive: true });
fs.writeFileSync(path.join(profile, 'NativeMessagingHosts/app.castnet.host.json'), JSON.stringify({
  name: 'app.castnet.host', description: 'Castnet (test)', path: path.join(app, 'castnet-host'), type: 'stdio',
  allowed_origins: [`chrome-extension://${EXT_ID}/`],
}));
const ctx = await chromium.launchPersistentContext(profile, {
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true, env,
  ignoreDefaultArgs: ['--disable-extensions', '--disable-component-extensions-with-background-pages'],
  args: ['--enable-unsafe-extension-debugging'],
});
const cdp = await ctx.browser().newBrowserCDPSession();
// Downloads behave like a normal Chrome: real file names, saved to a folder of our own.
await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: browserDownloads, eventsEnabled: true });
await cdp.send('Extensions.loadUnpacked', { path: path.join(root, 'dist/extensions/chrome') });
await sleep(1200);
const ext = await ctx.newPage();
await ext.goto(`chrome-extension://${EXT_ID}/popup/popup.html`);
const browserList = () => ext.evaluate(() => new Promise((r) => chrome.downloads.search({}, r)));
const uiCall = await ext.evaluate(() => chrome.downloads.setUiOptions({ enabled: false }).then(() => 'ok', (e) => String(e)));
check(uiCall === 'ok', `the extension may hide Chrome's download bubble while Castnet takes downloads (${uiCall})`);

const page = await ctx.newPage();
await page.goto('http://127.0.0.1:8765/takeover.html');
await sleep(800);
await fetch('http://127.0.0.1:8765/__reset');
const tabsBefore = ctx.pages().map((pg) => pg.url());
for (const id of ['unknown', 'tiny', 'blob', 'pdf', 'canvas', 'oneuse', 'big', 'newtab', 'formsend', 'formsend2', 'magnet', 'torrentfile']) {
  if (page.url().endsWith('/takeover.html')) await page.click(`#${id}`);
  else { check(false, `the page navigated away before #${id}: ${page.url()}`); break; }
  await sleep(1500);
}
await page.click('#keep', { modifiers: ['Alt'] });
await sleep(1500);
const stayed = page.url().endsWith('/takeover.html');
check(stayed, `the page stayed put after every click (${page.url()})`);

// Castnet's side
const TAKEN = ['notes.qqq', 'tiny.json', 'doc.pdf', 'week3-notes.pdf', 'Test-2-Review.pdf', 'big-video.mp4', 'new-tab.bin', 'grades.csv', 'report.bin'];
let items = [];
for (let i = 0; i < 120; i++) {
  items = appItems();
  if (TAKEN.every((n) => items.some((x) => x.filename === n && x.state === 'completed'))) break;
  await sleep(500);
}
const byName = (n) => items.find((x) => x.filename === n);
const done = (n) => byName(n)?.state === 'completed';
const same = (n, file) => done(n) && !!byName(n).outputs?.[0] && sha(byName(n).outputs[0]) === sha(path.join(media, file));
check(same('notes.qqq', 'aonly.mp4'), `a file type that wasn't on the old list went to Castnet, exact file (${byName('notes.qqq')?.state ?? 'missing'})`);
check(done('tiny.json'), `a 113-byte file went to Castnet (${byName('tiny.json')?.state ?? 'missing'})`);
check(done('doc.pdf'), `a click on a PDF link went to Castnet (${byName('doc.pdf')?.state ?? 'missing'})`);
check(same('week3-notes.pdf', 'aonly.mp4'), `a download that redirects to storage went to Castnet (${byName('week3-notes.pdf')?.state ?? 'missing'})`);
check(same('Test-2-Review.pdf', 'vonly.webm'), `a learning-site link whose signed token works once went to Castnet, full file (${byName('Test-2-Review.pdf')?.state ?? 'missing'})`);
check(same('big-video.mp4', 'progressive.mp4'), `a big file went to Castnet (${byName('big-video.mp4')?.state ?? 'missing'})`);
check(same('new-tab.bin', 'aonly.mp4'), `a link that opens in a new tab went to Castnet (${byName('new-tab.bin')?.state ?? 'missing'})`);
const grades = byName('grades.csv');
check(done('grades.csv') && fs.readFileSync(grades.outputs[0], 'utf8').includes('term,fall 2026'),
  `a form download (POST) went to Castnet with the form's data (${grades?.state ?? 'missing'})`);
check(same('report.bin', 'aonly.mp4'), `a form that redirects to the file went to Castnet (${byName('report.bin')?.state ?? 'missing'})`);
check(!byName('made-here.txt') && !byName('kept-in-browser.bin'), 'the file the page made and the ⌥-click stayed out of Castnet');
// Torrents: nobody seeds the test torrents, so they're only checked for arriving in Castnet as torrents.
const hasAria2 = fs.existsSync(path.join(root, 'dist/Castnet.app/Contents/Helpers/aria2c'));
check(!!byName('Test Magnet Show'), `a click on a magnet link went to Castnet (${byName('Test Magnet Show')?.state ?? 'missing'})`);
if (hasAria2) {
  check(!!byName('linux.iso') && byName('linux.iso').state !== 'failed',
    `a .torrent download went to Castnet, which read the torrent (${byName('linux.iso')?.state ?? 'missing'}: ${byName('linux.iso')?.detail ?? ''})`);
}
const empty = items.filter((x) => x.state === 'completed' && !(x.outputs?.[0] && fs.statSync(x.outputs[0]).size > 0));
check(empty.length === 0, `no download in Castnet is an empty file (${empty.map((x) => x.filename).join(', ') || 'none'})`);
for (const n of TAKEN) if (items.filter((x) => x.filename === n).length > 1) check(false, `${n} is listed more than once`);

// Fetched once: the browser's cancelled request costs next to nothing.
const st = await (await fetch('http://127.0.0.1:8765/__stats')).json();
const bigSize = fs.statSync(path.join(media, 'progressive.mp4')).size;
const sentBig = st.sent['big-video.mp4'] || 0;
check(sentBig < bigSize * 1.1, `the big file was sent about once: ${(sentBig / bigSize).toFixed(2)}× its size`);

// The app knows which extension version Chrome runs (it shows a banner when that's out of date).
const extVersions = appCall({ type: 'ping' }).extensions || {};
const ownVersion = JSON.parse(fs.readFileSync(path.join(root, 'dist/extensions/chrome/manifest.json'), 'utf8')).version;
check(extVersions['com.google.Chrome'] === ownVersion, `the app knows Chrome runs extension ${extVersions['com.google.Chrome'] ?? 'unknown'}`);

// The browser's side: none of Castnet's downloads, no copies; only what the browser had to keep.
await sleep(1500);
const list = await browserList();
check(!list.some((d) => TAKEN.some((n) => (d.filename || '').endsWith(n))), `the browser's download list has none of Castnet's (${list.map((d) => path.basename(d.filename || d.url)).join(', ') || 'empty'})`);
const saved = fs.readdirSync(browserDownloads).filter((f) => !f.startsWith('.')).sort();
// Without the torrent engine (a build made without aria2), Castnet hands the .torrent back to the browser.
const expected = ['kept-in-browser.bin', ...(hasAria2 ? [] : ['linux.iso.torrent']), 'made-here.txt'];
check(JSON.stringify(saved) === JSON.stringify(expected),
  `the browser saved only ${expected.join(', ')} (${saved.join(', ') || 'nothing'})`);
const tabsAfter = ctx.pages().map((pg) => pg.url());
check(tabsAfter.length === tabsBefore.length, `no empty tab left behind (${tabsAfter.join(', ')})`);

await ctx.close();
appProc.kill();
execFileSync('defaults', ['delete', 'app.castnet.mac.test']);
console.log(failures ? `\n${failures} CHECK(S) FAILED` : '\nTAKEOVER E2E PASSED');
process.exit(failures ? 1 : 0);
