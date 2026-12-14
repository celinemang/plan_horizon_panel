#!/usr/bin/env python3
"""Read the collector sheet (File > Download > CSV of the "batches" tab) and write the newest state of every response.

    python3 collector/latest_by_response.py batches.csv --out collector_out

Writes:
  latest.csv   one row per response: assignment, how far it got, and the checkpoint answers as JSON
  latest.json  the full newest snapshot per response (same content as the panel sent to Qualtrics)
  page_runs.csv  every page load of every response (a reload starts a new page run and a new robot run)

Newest = the page run with the latest client time, and in it the batch with the highest seq. Batches are cumulative.
A reload starts a new robot run that does not carry the earlier answers: latest.csv counts them in earlier_runs_with_answers,
and latest.json keeps their newest snapshots under earlier_page_runs.
"""
import argparse
import csv
import json
import os
import sys

csv.field_size_limit(sys.maxsize)


def snapshot(row):
    parts = [row.get('snapshot_%d' % i, '') for i in range(1, 7)]
    text = ''.join(p[1:] for p in parts if p)   # every stored part starts with one "~"
    return json.loads(text) if text else None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('csv')
    ap.add_argument('--out', default='collector_out')
    a = ap.parse_args()
    with open(a.csv, newline='', encoding='utf-8-sig') as f:
        rows = list(csv.DictReader(f))
    runs = {}
    bad = 0
    for r in rows:
        try:
            r['_snap'] = snapshot(r)
            r['_seq'] = int(r['seq'])
        except (ValueError, json.JSONDecodeError):
            bad += 1
            continue
        resp = r['response_id'] or 'pid:' + r['pid']
        runs.setdefault(resp, {}).setdefault(r['page_run_id'], []).append(r)

    os.makedirs(a.out, exist_ok=True)
    latest, flat, page_rows = {}, [], []
    for resp, by_run in sorted(runs.items()):
        ordered = sorted(by_run.items(), key=lambda kv: max(x['client_utc'] for x in kv[1]))
        for run_id, batches in ordered:
            last = max(batches, key=lambda x: x['_seq'])
            seqs = sorted(x['_seq'] for x in batches)
            page_rows.append({'response_id': resp, 'page_run_id': run_id, 'batches': len(batches),
                              'missing_seq': ' '.join(str(s) for s in range(1, seqs[-1] + 1) if s not in seqs),
                              'first_client_utc': min(x['client_utc'] for x in batches), 'last_client_utc': last['client_utc'],
                              'last_trigger': last['trigger']})
        run_id, batches = ordered[-1]
        last = max(batches, key=lambda x: x['_seq'])
        s = last['_snap'] or {}
        latest[resp] = {k: last[k] for k in ('response_id', 'pid', 'variant', 'drones', 'scene', 'layout', 'panel_version',
                                             'page_run_id', 'seq', 'trigger', 'client_utc')}
        latest[resp]['snapshot'] = s
        rc = s.get('run_complete') or {}
        # a reload starts a new robot run without the earlier answers: say so, they stay in latest.json / the sheet
        earlier = [rid for rid, bs in ordered[:-1]
                   if any((max(bs, key=lambda x: x['_seq'])['_snap'] or {}).get(c) for c in ('cp1', 'cp2', 'cp3'))]
        latest[resp]['earlier_page_runs'] = {rid: max(bs, key=lambda x: x['_seq'])['_snap'] for rid, bs in ordered[:-1]}
        flat.append({
            'response_id': last['response_id'], 'pid': last['pid'], 'variant': last['variant'], 'drones': last['drones'],
            'scene': last['scene'], 'layout': last['layout'], 'page_runs': len(ordered), 'earlier_runs_with_answers': len(earlier), 'last_trigger': last['trigger'],
            'last_client_utc': last['client_utc'], 'checkpoint_reached': last['checkpoint_id'],
            'cp1_submitted': bool(s.get('cp1')), 'cp2_submitted': bool(s.get('cp2')), 'cp3_submitted': bool(s.get('cp3')),
            'run_status': (rc.get('run_log') or {}).get('run_status', '') if isinstance(rc.get('run_log'), dict) else '',
            'unity_error': (s.get('unity_error') or {}).get('message', ''),
            'cp1': json.dumps(s.get('cp1')) if s.get('cp1') else '', 'cp2': json.dumps(s.get('cp2')) if s.get('cp2') else '',
            'cp3': json.dumps(s.get('cp3')) if s.get('cp3') else '',
            'run_log': json.dumps(rc.get('run_log')) if rc.get('run_log') is not None else '',
            'timeline': json.dumps(s.get('timeline') or []),
        })
    with open(os.path.join(a.out, 'latest.json'), 'w') as f:
        json.dump(latest, f, indent=1)
    for name, data in (('latest.csv', flat), ('page_runs.csv', page_rows)):
        with open(os.path.join(a.out, name), 'w', newline='') as f:
            if data:
                w = csv.DictWriter(f, fieldnames=list(data[0]))
                w.writeheader()
                w.writerows(data)
    print('%d batches, %d responses, %d unreadable rows -> %s' % (len(rows), len(flat), bad, a.out))


if __name__ == '__main__':
    main()
