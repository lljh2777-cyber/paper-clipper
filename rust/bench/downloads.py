"""Compare only the two download engines, with normal pacing on loopback."""
import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import shutil
import statistics
import threading
from compare import ROOT, NATIVE, digest, measure, require

REFERENCE = ROOT / 'rust/bench/downloads.mjs'
REPLAY = NATIVE.parent / 'examples' / ('replay.exe' if os.name == 'nt' else 'replay')


def load(corpus):
    manifest = corpus / 'manifest.json'
    cases = json.loads(manifest.read_bytes())['cases']
    plan = measure(['node', REFERENCE, 'plan', 'off', manifest])[0]
    bodies, expected, routes, missing = {}, [], [], []
    for case, paper in zip(cases, plan, strict=True):
        require(re.fullmatch(r'[a-z0-9-]+', case['id']), 'Invalid id')
        root = (corpus / case['id']).resolve()
        require(root.parent == corpus and digest((root / 'paper.html').read_bytes()) == case['htmlSha256'], 'Changed HTML')
        files = []
        for item, request in zip(case['images'], paper, strict=True):
            path = (root / item['name']).resolve()
            require(path.parent == root and path.is_file() and request.get('cacheKey'), 'Expected a cacheable fixture')
            data = path.read_bytes()
            require(digest(data) == item['sha256'], 'Changed asset')
            files.append([item['type'], len(data), item['sha256']])
            route = '/' + digest(item['url'].encode())
            bodies[route] = item['type'], data
            routes.append(route)
        expected.append(files)
        missing.append((routes[-1], paper[-1]['cacheKey']))
    return plan, bodies, expected, routes, missing


def measure_group(command, env=None, *, warm=False, observe=None):
    """Sample the full process tree, excluding the HTTP server."""
    import psutil
    import subprocess
    import time

    start = time.perf_counter_ns()
    with psutil.Popen(command, cwd=ROOT, env=env, stdin=subprocess.PIPE if warm else None,
                      stdout=subprocess.PIPE, stderr=subprocess.PIPE) as proc:
        if warm:
            # The importer has completed a throwaway article and is waiting for stdin.
            require(proc.stdout.readline().strip() == b'ready', 'Importer warm-up failed')
            start = time.perf_counter_ns()

        def sample():
            peak = 0
            next_observation = 0
            while proc.poll() is None:
                try:
                    rss = proc.memory_info().rss
                    for child in proc.children(recursive=True):
                        try:
                            rss += child.memory_info().rss
                        except psutil.NoSuchProcess:
                            pass
                    peak = max(peak, rss)
                    if observe is not None and time.monotonic() >= next_observation:
                        observe(rss)
                        next_observation = time.monotonic() + 1
                except psutil.NoSuchProcess:
                    break
                time.sleep(0.005)

            return peak

        with ThreadPoolExecutor(max_workers=1) as pool:
            monitor = pool.submit(sample)
            stdout, stderr = proc.communicate(b'go\n' if warm else None)
            elapsed = (time.perf_counter_ns() - start) / 1_000_000
            peak = monitor.result()
        require(proc.returncode == 0 and peak, f'Integration benchmark failed {stderr[:180]!r}')
    return json.loads(stdout), elapsed, peak


def fixture_server(bodies, calls):
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            calls.append(self.path)
            if self.path not in bodies:
                self.send_error(404)
                return
            mime, data = bodies[self.path]
            self.send_response(200)
            self.send_header('Content-Type', mime)
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, *_):
            pass

    return ThreadingHTTPServer(('127.0.0.1', 0), Handler)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('corpus', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--rounds', type=int, default=3)
    parser.add_argument('--integrated', action='store_true', help='Include the Node caller and worker (requires psutil)')
    args = parser.parse_args()
    require(1 <= args.rounds <= 20, 'Invalid number of rounds')
    plan, bodies, expected, routes, missing = load(args.corpus.resolve())
    out = args.output.resolve()
    out.mkdir(parents=True, exist_ok=False)
    inputs = out / 'plan.json'
    inputs.write_text(json.dumps(plan), encoding='utf-8')
    calls = []

    records = []
    with fixture_server(bodies, calls) as server:
        port = str(server.server_port)
        threading.Thread(target=server.serve_forever, daemon=True).start()

        def run(engine, stage, folder, expected_calls):
            calls.clear()
            command = ['node', REFERENCE] if engine == 'typescript' else [REPLAY]
            if args.integrated:
                result, elapsed, peak = measure_group(['node', REFERENCE, port, folder, inputs, engine])
            else:
                result, elapsed, peak = measure([*command, port, folder, inputs])
            require([r['files'] for r in result] == expected, f'{engine} {stage}: content mismatch')
            require(Counter(calls) == Counter(expected_calls), f'{engine} {stage}: unexpected requests {len(calls)}')
            stats = {k: sum(r['stats'][k] for r in result) for k in ('requests', 'hits', 'retries', 'paused')}
            require(stats == dict(requests=len(calls), hits=len(routes)-len(calls), retries=0, paused=0), 'Wrong counters')
            records.append(dict(engine=engine, stage=stage, ms=elapsed, peakBytes=peak, **stats))
            print(engine, stage, len(calls), round(elapsed), round(peak/2**20, 1), flush=True)

        engines = ['typescript', 'rust']
        for i in range(args.rounds):
            for engine in engines:
                cache = out / f'{engine}-{i}'
                run(engine, 'cold', cache, routes)
                run(engine, 'warm', cache, [])
            engines.reverse()
        # Verify each engine consumes the other's checkpoints. Leave the last
        # file of each paper out of a fresh cache to model an interrupted save.
        for old, engine in [engines, engines[::-1]]:
            cache = out / f'{old}-0'
            run(engine, 'cross', cache, [])
            partial = out / f'partial-{engine}'
            partial.mkdir()
            for path in cache.glob('*.pcache'):
                with path.open('rb') as f:
                    meta = json.loads(f.read(512))
                if meta['key'] not in {key for _, key in missing}:
                    shutil.copyfile(path, partial / path.name)
            run(engine, 'restart', partial, [route for route, _ in missing])
        server.shutdown()

    summary = {}
    for engine in engines:
        summary[engine] = {}
        for stage in ('cold', 'warm', 'cross', 'restart'):
            rows = [r for r in records if r['engine'] == engine and r['stage'] == stage]
            summary[engine][stage] = dict(medianMs=statistics.median(x['ms'] for x in rows),
                peakMiB=max(x['peakBytes'] for x in rows) / 2**20, requests=rows[0]['requests'], hits=rows[0]['hits'])
    result = dict(papers=len(plan), files=len(routes), bytes=sum(f[1] for paper in expected for f in paper),
                  rounds=args.rounds, integrated=args.integrated, summary=summary, measurements=records)
    (out / 'downloads.json').write_text(json.dumps(result, indent=2) + '\n', encoding='utf-8')


if __name__ == '__main__':
    main()
