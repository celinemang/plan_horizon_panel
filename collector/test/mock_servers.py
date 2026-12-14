#!/usr/bin/env python3
"""Local test only. Two servers:
  :8850  the panel repo (static) + a test config (collectorUrl -> :8851, this origin allowed) + parent.html (stands in for Qualtrics)
  :8851  a stand-in for the Apps Script web app: POST /exec stores the batch like apps_script.gs (dedup by batch_id, "~" parts)
         and answers with a 302 to /echo (as script.google.com does), whose JSON reply carries Access-Control-Allow-Origin: *.
         GET /rows -> all stored rows; GET /control?fail=N -> the next N POSTs fail with HTTP 500; GET /reset.
         rows are also written to batches.csv in --out (same columns as the sheet).
    python3 collector/test/mock_servers.py --out /tmp/x
"""
import argparse
import csv
import json
import os
import threading
import uuid
from datetime import datetime, timezone
from http.server import SimpleHTTPRequestHandler, BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
HEADER = ['received_utc', 'batch_id', 'page_run_id', 'seq', 'trigger', 'checkpoint_id', 'client_utc', 'response_id', 'pid',
          'variant', 'drones', 'scene', 'layout', 'panel_version', 'snapshot_parts'] + ['snapshot_%d' % i for i in range(1, 7)]
CELL = 45000
state = {'rows': [], 'fail': 0, 'replies': {}, 'posts': 0, 'beacon_like': 0}
lock = threading.Lock()
OUT = None


def save_csv():
    with open(os.path.join(OUT, 'batches.csv'), 'w', newline='') as f:
        w = csv.DictWriter(f, fieldnames=HEADER)
        w.writeheader()
        w.writerows(state['rows'])


class Panel(SimpleHTTPRequestHandler):
    def __init__(self, *a, **k):
        super().__init__(*a, directory=ROOT, **k)

    def log_message(self, *a):
        pass

    def end_headers(self):
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()

    def do_GET(self):
        path = urlparse(self.path).path
        if path == '/config/config.json':
            cfg = json.load(open(os.path.join(ROOT, 'config', 'config.json')))
            cfg['allowedOrigins'] = cfg['allowedOrigins'] + ['http://127.0.0.1:8850']
            cfg['targetOrigin'] = 'http://127.0.0.1:8850'
            cfg['collectorUrl'] = 'http://127.0.0.1:8851/exec'
            return self.send_json(cfg)
        if path == '/parent.html':
            return self.send_bytes(open(os.path.join(os.path.dirname(__file__), 'parent.html'), 'rb').read(), 'text/html')
        return super().do_GET()

    def send_json(self, obj):
        self.send_bytes(json.dumps(obj).encode(), 'application/json')

    def send_bytes(self, b, ctype):
        self.send_response(200)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(b)))
        self.end_headers()
        self.wfile.write(b)


class Collector(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def reply(self, code, obj, cors=True):
        b = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        if cors:
            self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Content-Length', str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def do_OPTIONS(self):   # Apps Script cannot answer a preflight: fail it so a non-simple request is caught by the test
        self.send_response(405)
        self.end_headers()

    def do_GET(self):
        u = urlparse(self.path)
        q = parse_qs(u.query)
        if u.path == '/echo':
            with lock:
                obj = state['replies'].pop(q.get('id', [''])[0], {'ok': False, 'error': 'no reply'})
            return self.reply(200, obj)
        if u.path == '/rows':
            with lock:
                return self.reply(200, {'rows': state['rows'], 'posts': state['posts']})
        if u.path == '/control':
            with lock:
                state['fail'] = int(q.get('fail', ['0'])[0])
                state['no_cors_redirect'] = q.get('no_cors_redirect', ['0'])[0] == '1'
            return self.reply(200, {'ok': True})
        if u.path == '/reset':
            with lock:
                state.update(rows=[], fail=0, replies={}, posts=0)
                save_csv()
            return self.reply(200, {'ok': True})
        return self.reply(404, {'ok': False})

    def do_POST(self):
        n = int(self.headers.get('Content-Length') or 0)
        body = self.rfile.read(n).decode('utf-8')
        with lock:
            state['posts'] += 1
            if self.headers.get('Content-Type', '').split(';')[0].strip() != 'text/plain':
                obj = {'ok': False, 'error': 'content type ' + self.headers.get('Content-Type', '')}
            elif state['fail'] > 0:
                state['fail'] -= 1
                return self.reply(500, {'ok': False, 'error': 'injected failure'}, cors=False)
            else:
                obj = self.store(body)
            rid = uuid.uuid4().hex
            state['replies'][rid] = obj
        self.send_response(302)   # like script.google.com: the answer is fetched from another URL
        if not state.get('no_cors_redirect'):
            self.send_header('Access-Control-Allow-Origin', '*')   # a CORS fetch needs it on the redirect too (Google sends it)
        self.send_header('Location', 'http://127.0.0.1:8851/echo?id=' + rid)
        self.send_header('Content-Length', '0')
        self.end_headers()

    def store(self, body):
        try:
            b = json.loads(body)
        except ValueError:
            return {'ok': False, 'error': 'bad json'}
        if b.get('schema') != 'collector-1' or not isinstance(b.get('batch_id'), str):
            return {'ok': False, 'error': 'bad batch'}
        if any(r['batch_id'] == b['batch_id'] for r in state['rows']):
            return {'ok': True, 'batch_id': b['batch_id'], 'duplicate': True}
        snap = json.dumps(b.get('snapshot'), separators=(',', ':'))
        parts = ['~' + snap[i:i + CELL] for i in range(0, len(snap), CELL)]
        row = {k: ('' if b.get(k) is None else str(b.get(k))) for k in HEADER}
        row['received_utc'] = datetime.now(timezone.utc).isoformat()
        row['snapshot_parts'] = str(len(parts))
        for i in range(6):
            row['snapshot_%d' % (i + 1)] = parts[i] if i < len(parts) else ''
        state['rows'].append(row)
        save_csv()
        return {'ok': True, 'batch_id': b['batch_id']}


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('--out', required=True)
    OUT = ap.parse_args().out
    os.makedirs(OUT, exist_ok=True)
    save_csv()
    a = ThreadingHTTPServer(('127.0.0.1', 8850), Panel)
    b = ThreadingHTTPServer(('127.0.0.1', 8851), Collector)
    threading.Thread(target=a.serve_forever, daemon=True).start()
    print('panel http://127.0.0.1:8850  collector http://127.0.0.1:8851', flush=True)
    b.serve_forever()
