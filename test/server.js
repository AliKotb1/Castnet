// Test HTTP server with byte-range support, a per-connection speed limit (to show
// the benefit of multiple connections), and Referer/Cookie checks (to prove the app
// replays the browser's headers).
//   node test/server.js MEDIA_DIR [port]
//   /protected/<file>  requires Referer: http://127.0.0.1:<port>/page.html and Cookie: session=letmein
//   /slow/<file>       limited to ~2 MB/s per connection
//   /live.m3u8         sliding-window live playlist built from hls-aes/720p segments
const http = require('http');
const crypto = require('crypto');
const SECRET = crypto.randomBytes(16).toString('hex');
// Signed links that expire, like Facebook/Google CDN URLs: /expiring/<file>?exp=<ms>&sig=<hmac>
function sign(file, exp) { return crypto.createHmac('sha256', SECRET).update(`${file}|${exp}`).digest('hex').slice(0, 24); }
function freshLink(file, ttlSec, port) {
  const exp = Date.now() + ttlSec * 1000;
  return `http://127.0.0.1:${port}/expiring/${file}?exp=${exp}&sig=${sign(file, exp)}`;
}
const fs = require('fs');
const path = require('path');

const root = path.resolve(process.argv[2] || '.');
const port = Number(process.argv[3] || 8765);
const started = Date.now();
const stats = { requests: 0, ranges: 0, maxParallel: 0, active: 0, sent: {} };   // sent: bytes per download name

const MIME = {
  '.mp4': 'video/mp4', '.m4s': 'video/iso.segment', '.ts': 'video/mp2t', '.m3u8': 'application/vnd.apple.mpegurl',
  '.mpd': 'application/dash+xml', '.html': 'text/html; charset=utf-8', '.json': 'application/json', '.key': 'application/octet-stream',
};

function sendFile(req, res, file, { slow = false, expiresAt = 0, attachment = '' } = {}) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404); return res.end('not found'); }
    const type = MIME[path.extname(file)] || 'application/octet-stream';
    const etag = `"${st.size}-${Math.floor(st.mtimeMs)}"`;
    let start = 0;
    let end = st.size - 1;
    let status = 200;
    const range = req.headers.range;
    const ifRange = req.headers['if-range'];
    if (range && (!ifRange || ifRange === etag)) {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      if (m) {
        start = m[1] ? Number(m[1]) : st.size - Number(m[2]);
        end = m[1] && m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1;
        if (start >= st.size) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
        status = 206;
        stats.ranges++;
      }
    }
    const headers = {
      'Content-Type': type, 'Accept-Ranges': 'bytes', 'ETag': etag, 'Content-Length': end - start + 1,
      'Access-Control-Allow-Origin': '*',
    };
    if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
    if (attachment) headers['Content-Disposition'] = `attachment; filename="${attachment}"`;
    res.writeHead(status, headers);
    if (req.method === 'HEAD') return res.end();
    stats.active++;
    stats.maxParallel = Math.max(stats.maxParallel, stats.active);
    const done = () => { stats.active--; };
    res.on('close', done);
    const stream = fs.createReadStream(file, { start, end, highWaterMark: 64 * 1024 });
    const name = attachment || path.basename(file);
    res.on('close', () => stream.destroy());   // the client hung up: stop reading
    stream.on('data', (c) => { if (!res.destroyed) stats.sent[name] = (stats.sent[name] || 0) + c.length; });
    if (!slow) return stream.pipe(res);
    // ~2 MB/s per connection
    stream.on('data', (chunk) => {
      // Expired signed link: the CDN cuts the connection.
      if (expiresAt && Date.now() > expiresAt) { stream.destroy(); res.destroy(); return; }
      stream.pause();
      res.write(chunk, () => setTimeout(() => stream.resume(), 32));
    });
    stream.on('end', () => res.end());
  });
}

// Segments of hls-aes/720p.m3u8 with the key line in force for each one.
function vodSegments() {
  const lines = fs.readFileSync(path.join(root, 'hls-aes/720p.m3u8'), 'utf8').split(/\r?\n/);
  const segs = [];
  let key = '';
  let inf = '';
  for (const l of lines) {
    if (l.startsWith('#EXT-X-KEY')) key = l.replace(/URI="([^"]+)"/, (m, u) => `URI="/hls-aes/${u}"`);
    else if (l.startsWith('#EXTINF')) inf = l;
    else if (l && !l.startsWith('#')) segs.push({ key, inf, uri: `/hls-aes/${l}` });
  }
  return segs;
}

function livePlaylist(res) {
  const segs = vodSegments();
  const elapsed = Math.floor((Date.now() - started) / 3000); // a new segment "airs" every 3 s
  const window = 3;
  const last = Math.min(segs.length - 1, elapsed + window - 1);
  const first = Math.max(0, last - window + 1);
  let body = `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:9\n#EXT-X-MEDIA-SEQUENCE:${first}\n`;
  for (let i = first; i <= last; i++) body += `${segs[i].key}\n${segs[i].inf}\n${segs[i].uri}\n`;
  if (last === segs.length - 1) body += '#EXT-X-ENDLIST\n';
  res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' });
  res.end(body);
}

const usedOnce = new Set();
const usedCount = new Map();
http.createServer((req, res) => {
  stats.requests++;
  const url = new URL(req.url, `http://127.0.0.1:${port}`);
  let p = decodeURIComponent(url.pathname);
  if (p === '/__stats') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(stats)); }
  if (p === '/__reset') { Object.assign(stats, { requests: 0, ranges: 0, maxParallel: 0, sent: {} }); res.writeHead(204); return res.end(); }
  if (p === '/live.m3u8') return livePlaylist(res);
  if (p === '/fresh-link') {
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
    return res.end(freshLink(url.searchParams.get('file') || 'progressive.mp4', Number(url.searchParams.get('ttl') || 8), port));
  }
  if (p === '/expiring.html') {
    const ttl = Number(url.searchParams.get('ttl') || 10);
    const link = freshLink('progressive.mp4', ttl, port);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Expiring Video</title></head>
<body style="font-family:-apple-system;margin:40px"><h1>Video with an expiring link (${ttl}s)</h1>
<video src="${link}" width="640" height="360" controls muted autoplay></video></body></html>`);
  }
  if (p.startsWith('/expiring/')) {
    const file = p.slice('/expiring/'.length);
    const exp = Number(url.searchParams.get('exp'));
    if (!exp || url.searchParams.get('sig') !== sign(file, exp) || Date.now() > exp) {
      stats.expired = (stats.expired || 0) + 1;
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      return res.end('link expired');
    }
    return sendFile(req, res, path.join(root, path.normalize(file)), { slow: true, expiresAt: exp });
  }
  // Download takeover test page: an unknown type, a tiny file, a one-time link, a file the page makes.
  if (p === '/takeover.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Takeover test</title></head><body>
<a id="unknown" href="/aonly.mp4?k=${Date.now()}" download="notes.qqq">notes.qqq</a>
<a id="tiny" href="/player.json?k=${Date.now()}" download="tiny.json">tiny.json</a>
<a id="blob" download="made-here.txt">made-here.txt</a>
<a id="pdf" href="/doc.pdf?k=${Date.now()}">Lecture slides (PDF)</a>
<a id="canvas" href="/r/attach/aonly.mp4?as=week3-notes.pdf&k=${Date.now()}">Download week 3 notes</a>
<a id="oneuse" href="/canvas/vonly.webm?as=Test-2-Review.pdf&k=${Date.now()}">Test 2 review (signed link that works once)</a>
<a id="big" href="/slow/attach/progressive.mp4?as=big-video.mp4&k=${Date.now()}">A big file</a>
<a id="newtab" href="/attach/aonly.mp4?as=new-tab.bin&k=${Date.now()}" target="_blank">Opens in a new tab</a>
<a id="keep" href="/attach/aonly.mp4?as=kept-in-browser.bin&k=${Date.now()}">⌥-click keeps this one in the browser</a>
<a id="magnet" href="magnet:?xt=urn:btih:5e6a1f0c2b3d4e5f60718293a4b5c6d7e8f90a1b&dn=Test+Magnet+Show&tr=udp%3A%2F%2F127.0.0.1%3A1">A magnet link</a>
<a id="torrentfile" href="/torrent/linux.iso.torrent?k=${Date.now()}">A .torrent file</a>
<form id="form" method="post" action="/form-export"><input name="report" value="grades"><input name="term" value="fall 2026"><button id="formsend">Export</button></form>
<form id="form2" method="post" action="/form-redirect"><input name="file" value="aonly.mp4"><button id="formsend2">Export and redirect</button></form>
<script>document.getElementById('blob').href = URL.createObjectURL(new Blob(['made by the page'], { type: 'text/plain' }));</script>
</body></html>`);
  }
  // A .torrent file (bencoded; one 1 MB file called linux.iso), sent as a download like trackers do.
  if (p.startsWith('/torrent/')) {
    const name = 'linux.iso';
    const pieces = Buffer.alloc(80, 7);   // 4 × 20-byte piece hashes (nobody seeds it: it only has to parse)
    const t = Buffer.concat([Buffer.from(`d8:announce19:udp://127.0.0.1:1/a4:infod6:lengthi1048576e4:name${name.length}:${name}` +
      `12:piece lengthi262144e6:pieces${pieces.length}:`), pieces, Buffer.from('ee')]);
    res.writeHead(200, { 'Content-Type': 'application/x-bittorrent', 'Content-Length': t.length,
      'Content-Disposition': `attachment; filename="${path.basename(p)}"` });
    return res.end(t);
  }
  // A small real PDF (browsers open these in their viewer unless something catches the click).
  if (p === '/doc.pdf') {
    const pdf = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n' +
      '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n');
    res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': pdf.length });
    return res.end(pdf);
  }
  // A form that answers with a file (like "Export grades as CSV"): only a POST with the right fields works.
  if (p === '/form-export' || p === '/form-redirect') {
    if (req.method !== 'POST') { res.writeHead(405); return res.end('POST only'); }
    let body = '';
    req.on('data', (c) => { body += c; });
    return req.on('end', () => {
      const f = new URLSearchParams(body);
      stats.formPosts = (stats.formPosts || 0) + 1;
      if (p === '/form-redirect') {   // POST, then "303 See Other" to the file
        res.writeHead(303, { Location: `/attach/${f.get('file')}?as=report.bin&k=${Date.now()}` });
        return res.end();
      }
      if (f.get('report') !== 'grades' || f.get('term') !== 'fall 2026') { res.writeHead(400); return res.end('bad form'); }
      const csv = `student,grade\nali,A\nterm,${f.get('term')}\n`;
      res.writeHead(200, { 'Content-Type': 'text/csv', 'Content-Disposition': 'attachment; filename="grades.csv"', 'Content-Length': Buffer.byteLength(csv) });
      return res.end(csv);
    });
  }
  // /canvas/<file>?as=<name>: like a learning site's download link: every visit redirects to storage
  // with a new signed token that works only once.
  if (p.startsWith('/canvas/')) {
    const token = crypto.randomBytes(8).toString('hex');
    res.writeHead(302, { Location: `/limited/attach/${p.slice('/canvas/'.length)}?n=1&as=${encodeURIComponent(url.searchParams.get('as') || '')}&token=${token}` });
    return res.end();
  }
  // /r/<path>: a redirect to <path>, like a learning site's download link that hops to signed storage.
  if (p.startsWith('/r/')) {
    res.writeHead(302, { Location: p.slice(2) + url.search });
    return res.end();
  }
  // /limited/<path>?n=K: the first K requests get the file; after that "200 OK" with nothing,
  // like a learning site's download token once it's used up.
  if (p.startsWith('/limited/')) {
    const key = p + url.search;
    const used = (usedCount.get(key) || 0) + 1;
    usedCount.set(key, used);
    if (used > Number(url.searchParams.get('n') || 1)) {
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': 0 });
      return res.end();
    }
    p = p.slice('/limited'.length);
  }
  // One-time links (like some signed download URLs): the first request works, later ones get 410.
  if (p.startsWith('/once/')) {
    const key = p + url.search;
    if (usedOnce.has(key)) { res.writeHead(410, { 'Content-Type': 'text/plain' }); return res.end('link already used'); }
    usedOnce.add(key);
    p = p.slice('/once'.length);
  }
  if (p === '/api/player.json') p = '/player.json';
  if (p === '/' ) p = '/page.html';
  let slow = false;
  if (p.startsWith('/protected/')) {
    const okRef = (req.headers.referer || '').startsWith(`http://127.0.0.1:${port}/page.html`);
    const okCookie = /(?:^|;\s*)session=letmein(?:;|$)/.test(req.headers.cookie || '');
    if (!okRef || !okCookie) { res.writeHead(403); return res.end(`forbidden (referer ok: ${okRef}, cookie ok: ${okCookie})`); }
    p = p.slice('/protected'.length);
  }
  if (p.startsWith('/slow/')) { slow = true; p = p.slice('/slow'.length); }
  // /attach/<file>?as=<name>: the server says "download this" (Content-Disposition: attachment).
  let attachment = '';
  if (p.startsWith('/attach/')) { p = p.slice('/attach'.length); attachment = url.searchParams.get('as') || path.basename(p); }
  const file = path.join(root, path.normalize(p));
  if (!file.startsWith(root)) { res.writeHead(400); return res.end(); }
  sendFile(req, res, file, { slow, attachment });
}).listen(port, '127.0.0.1', () => console.log(`test server on http://127.0.0.1:${port} serving ${root}`));
