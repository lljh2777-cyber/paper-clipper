"""Offline CLI comparison on the same retained Skill captures and image bytes."""
import argparse
from collections import Counter
import json
import os
from pathlib import Path
import re
import statistics
import threading
from urllib.parse import unquote
from compare import ROOT, NATIVE, digest, measure, require
from downloads import fixture_server, load, measure_group

CLI = NATIVE.with_name('paper-clipper' + NATIVE.suffix)
OFFLINE = '--import=' + (ROOT / 'rust/bench/offline.mjs').as_uri()


def signature(report, original, dest):
    require(report['status'] == 'saved' and report['saved'], 'Unexpected save status')
    require(json.loads(Path(report['reportPath']).read_bytes()) == report, 'Saved report differs from stdout')
    file = Path(report['output']).resolve()
    require(file == dest / 'paper.md', 'Unexpected output path')
    md = file.read_bytes()
    inventory = report['conversion']['integrity']
    require(digest(md) == inventory['markdownSha256'], 'Markdown digest mismatch')
    assets = {}
    for item in inventory['files']:
        relative = item['path']
        target = (dest / unquote(relative)).resolve()
        require(target.parent.parent == dest and target.is_file(), 'Invalid image path')
        actual = digest(target.read_bytes())
        require(actual == item['sha256'], 'Asset changed')
        assets[target.name] = actual
        md = md.replace(relative.encode(), ('images/' + target.name).encode())
    require(assets == {f['name']: f['sha256'] for f in original['files']}, 'Wrong asset set')
    return digest(md), inventory['metrics'], report['resolution']


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('corpus', type=Path)
    parser.add_argument('baseline', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--rounds', type=int, default=3)
    args = parser.parse_args()
    require(1 <= args.rounds <= 10, 'Invalid rounds')
    corpus, baseline, output = (p.resolve() for p in (args.corpus, args.baseline, args.output))
    ref = json.loads((baseline / 'report.json').read_bytes())
    require(ref['mode'] == 'corpus' and ref['status'] == 'passed', 'Expected a passing corpus run')
    plan, bodies, _, routes, _ = load(corpus)
    require(len(plan) == len(ref['cases']), 'Case count mismatch')
    samples = []
    for paper, case in zip(plan, ref['cases'], strict=True):
        capture = (baseline / case['paths']['skill'] / 'capture/paper.html').resolve()
        doi = case['identity']['doi']
        require(capture.is_relative_to(baseline) and digest(capture.read_bytes()) == case['inputSha256'], 'Changed capture')
        require(re.fullmatch(r'10\.[0-9]{4,9}/[^\s]+', doi) and re.fullmatch(r'[a-z0-9-]+', case['id']), 'Invalid fixture')
        samples.append((case, capture, doi, ['/' + digest(r['url'].encode()) for r in paper]))
    output.mkdir(parents=True, exist_ok=False)
    engines = ['typescript', 'rust']
    records, expected, requests = [], {}, []
    with fixture_server(bodies, requests) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        for i in range(args.rounds):
            for engine in engines:
                rust = engine == 'rust'
                env = dict(os.environ, PAPER_CLIPPER_IMAGE_ENGINE=engine, PAPER_CLIPPER_IMAGE_CACHE='off',
                           PAPER_TEST_PORT=str(server.server_port),
                           NODE_OPTIONS=(os.environ.get('NODE_OPTIONS', '') + ' ' + OFFLINE).strip())
                for action in ['save', 'check', 'resolve']:
                    elapsed, peak = 0, 0
                    requests.clear()
                    for case, capture, doi, urls in samples:
                        dest = output / f'{engine}-{i}' / case['id']
                        if action == 'check':
                            cmd = [CLI, 'check'] if rust else ['node', 'scripts/check-paper.mjs']
                            result, ms, rss = measure([*cmd, baseline / case['paths']['extension'], '--json'])
                            value = result
                        else:
                            cmd = [CLI, 'save'] if rust else ['node', 'scripts/save-paper.mjs']
                            if action == 'save':
                                start = len(requests)
                                result, ms, rss = measure_group([*cmd, doi, '--html', capture, '--download-assets',
                                                                '-o', dest], env)
                                require(Counter(requests[start:]) == Counter(urls), 'Unexpected image requests')
                                value = signature(result, case, dest)
                            else:
                                result, ms, rss = measure([*cmd, doi, '--resolve-only'])
                                value = result['resolution']
                        key = action, case['id']
                        require(expected.setdefault(key, value) == value, f'Output differs for {key}')
                        elapsed += ms
                        peak = max(peak, rss)
                    require(len(requests) == (len(routes) if action == 'save' else 0), 'Unexpected request count')
                    records.append(dict(engine=engine, action=action, round=i+1, ms=elapsed, peakBytes=peak,
                                        requests=len(requests)))
                    print(i + 1, engine, action, round(elapsed, 1), round(peak/2**20, 1), flush=True)
            engines.reverse()
        server.shutdown()
    summary = {}
    for name in engines:
        summary[name] = {}
        for action in ['save', 'check', 'resolve']:
            rows = [row for row in records if row['engine'] == name and row['action'] == action]
            summary[name][action] = dict(medianMs=statistics.median(r['ms'] for r in rows),
                                         peakMiB=max(r['peakBytes'] for r in rows) / 2**20)
    result = dict(status='passed', rounds=args.rounds, papers=len(samples), images=len(routes),
                  summary=summary, measurements=records)
    (output / 'results.json').write_text(json.dumps(result, indent=2) + '\n', encoding='utf-8')


if __name__ == '__main__':
    main()
