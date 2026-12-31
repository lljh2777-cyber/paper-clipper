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
    parser.add_argument('--conversion', action='store_true',
                        help='Keep the Rust CLI and image worker fixed and vary only the article converter')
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
    engines = ['typescript', 'typescript-reuse', 'rust'] if args.conversion else ['typescript', 'rust']
    actions = ['convert', 'save'] if args.conversion else ['save', 'check', 'resolve']
    records, expected, requests = [], {}, []
    with fixture_server(bodies, requests) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        for i in range(args.rounds):
            # Rotate the first converter to spread cold-start costs across all three modes.
            offset = i % len(engines)
            for engine in engines[offset:] + engines[:offset]:
                rust = engine == 'rust'
                env = dict(os.environ, PAPER_CLIPPER_IMAGE_ENGINE='rust' if args.conversion else engine,
                           PAPER_CLIPPER_IMAGE_CACHE='off',
                           PAPER_TEST_PORT=str(server.server_port),
                           NODE_OPTIONS=(os.environ.get('NODE_OPTIONS', '') + ' ' + OFFLINE).strip())
                if args.conversion:
                    env['PAPER_CLIPPER_CONVERTER'] = engine
                for action in actions:
                    elapsed, peak = 0, 0
                    details = []
                    requests.clear()
                    for case, capture, doi, urls in samples:
                        dest = output / f'{engine}-{i}' / case['id']
                        if args.conversion:
                            dest = dest / action
                            start = len(requests)
                            cmd = [CLI, 'save', doi, '--html', capture, '-o', dest]
                            if action == 'save':
                                cmd += ['--template', ROOT / 'scripts/in-app-paper.json', '--download-assets']
                            result, ms, rss = measure_group(cmd, env)
                            require(result['status'] == 'saved' and result['saved'], 'Unexpected conversion result')
                            paper = dest / 'paper.md'
                            sidecar = json.loads((dest / 'paper.md.report.json').read_bytes())
                            attempt = sidecar['attempts'][-1]
                            stats = attempt.get('converter', {'engine': 'typescript'})
                            require(stats['engine'] == engine, 'Wrong converter')
                            raw = Path(attempt['markdown']).read_bytes()
                            require(result['conversion']['quality']['passed'], 'Quality check failed')
                            if action == 'save':
                                require(Counter(requests[start:]) == Counter(urls), 'Unexpected image requests')
                                value = signature(result, case, dest)
                            else:
                                require(paper.read_bytes() == raw, 'Unrequested template change')
                                value = digest(raw)
                            normalized = value[0] if action == 'save' else value
                            raw_hash = digest(raw)
                            value = (value, raw_hash, attempt['quality'])
                            details.append(dict(id=case['id'], ms=ms, peakBytes=rss, converter=stats,
                                                extractedSha256=raw_hash, markdownSha256=digest(paper.read_bytes()),
                                                normalizedSha256=normalized))
                        elif action == 'check':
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
                                        requests=len(requests), **({'cases': details} if args.conversion else {})))
                    print(i + 1, engine, action, round(elapsed, 1), round(peak/2**20, 1), flush=True)
        server.shutdown()
    summary = {}
    for name in engines:
        summary[name] = {}
        for action in actions:
            rows = [row for row in records if row['engine'] == name and row['action'] == action]
            summary[name][action] = dict(medianMs=statistics.median(r['ms'] for r in rows),
                                         peakMiB=max(r['peakBytes'] for r in rows) / 2**20)
    result = dict(status='passed', rounds=args.rounds, papers=len(samples), images=len(routes),
                  summary=summary, measurements=records)
    if args.conversion:
        result['mode'] = 'conversion'
    (output / 'results.json').write_text(json.dumps(result, indent=2) + '\n', encoding='utf-8')


if __name__ == '__main__':
    main()
