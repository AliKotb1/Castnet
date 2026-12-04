#!/usr/bin/env python3
"""Local torrent lab: makes a multi-file torrent, runs a tiny HTTP tracker and a seeding aria2c,
so torrent downloads can be tested without the internet.
   test/torrent-lab.py <lab-dir> vendor/bin/aria2c     prints the .torrent path and magnet link, then keeps running.
Then, with the test server on :8765:
   PATH="$PWD/vendor/bin:$PATH" CASTNET_TEST_MAGNET='<magnet>' CASTNET_TEST_TORRENT_SHA=<sha of episode1.bin> \
   CASTNET_HOME=/tmp/x "$(swift build -c release --package-path app --show-bin-path)/castnet-selftest" http://127.0.0.1:8765"""
import hashlib, http.server, os, socketserver, subprocess, sys, threading, urllib.parse, time

lab, aria2 = sys.argv[1], sys.argv[2]
TRACKER, SEED = 7880, 7881

def benc(v):
    if isinstance(v, int): return b'i%de' % v
    if isinstance(v, str): v = v.encode()
    if isinstance(v, bytes): return b'%d:%s' % (len(v), v)
    if isinstance(v, list): return b'l' + b''.join(benc(x) for x in v) + b'e'
    if isinstance(v, dict): return b'd' + b''.join(benc(k) + benc(v[k]) for k in sorted(v)) + b'e'
    raise TypeError(v)

seed = os.path.join(lab, 'seed')
files = [('Lab Show/video/episode1.bin', 24 * 1024 * 1024), ('Lab Show/notes.txt', 3000)]
for rel, size in files:
    p = os.path.join(seed, rel)
    if not os.path.exists(p) or os.path.getsize(p) != size:
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, 'wb') as f: f.write(os.urandom(size))
plen = 256 * 1024
data = b''.join(open(os.path.join(seed, r), 'rb').read() for r, _ in files)
pieces = b''.join(hashlib.sha1(data[i:i + plen]).digest() for i in range(0, len(data), plen))
info = {'name': 'Lab Show', 'piece length': plen, 'pieces': pieces,
        'files': [{'length': s, 'path': r.split('/')[1:]} for r, s in files]}
announce = f'http://127.0.0.1:{TRACKER}/announce'
tfile = os.path.join(lab, 'lab-show.torrent')
open(tfile, 'wb').write(benc({'announce': announce, 'info': info}))
ih = hashlib.sha1(benc(info)).hexdigest()
print('TORRENT', tfile, flush=True)
print('MAGNET', f'magnet:?xt=urn:btih:{ih}&dn=Lab+Show&tr={urllib.parse.quote(announce, safe="")}', flush=True)
print('SHA', {r: hashlib.sha256(open(os.path.join(seed, r), 'rb').read()).hexdigest() for r, _ in files}, flush=True)

class Tracker(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        peers = bytes([127, 0, 0, 1]) + SEED.to_bytes(2, 'big')
        if q.get('port', [''])[0] == str(SEED): peers = b''   # the seeder itself
        body = benc({'interval': 5, 'complete': 1, 'incomplete': 0, 'peers': peers})
        self.send_response(200); self.send_header('Content-Length', str(len(body))); self.end_headers()
        self.wfile.write(body)
    def log_message(self, *a): pass
socketserver.TCPServer.allow_reuse_address = True
threading.Thread(target=socketserver.ThreadingTCPServer(('127.0.0.1', TRACKER), Tracker).serve_forever, daemon=True).start()

seeder = subprocess.Popen([aria2, '--no-conf', '-d', seed, '-T', tfile, '--check-integrity=true', '--seed-ratio=0.0',
                           f'--listen-port={SEED}', '--enable-dht=false', '--enable-dht6=false', '--bt-enable-lpd=false',
                           '--enable-peer-exchange=false', '--summary-interval=0', '--console-log-level=warn',
                           '--bt-max-peers=0'], stdout=subprocess.DEVNULL, stderr=open(os.path.join(lab, 'seeder.log'), 'w'))
print('READY', flush=True)
try:
    while seeder.poll() is None: time.sleep(1)
finally:
    seeder.terminate()
