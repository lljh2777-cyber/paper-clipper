"""Offline startup, warm session and directory import comparison on retained captures."""
import argparse
from collections import Counter
import json
import os
from pathlib import Path
import re
import statistics
import threading
from urllib.parse import unquote

from cli import OFFLINE
from compare import ROOT, digest, require
from downloads import fixture_server, load, measure_group

ENGINES = ['typescript', 'typescript-reuse', 'rust']
DRIVER = ROOT / 'rust/bench/startup.mjs'


def read(path):
    return json.loads(path.read_bytes())


def prepare(baseline, inputs, plan):
    reference = read(baseline / 'report.json')
    require(reference['mode'] == 'corpus' and reference['status'] == 'passed', 'Expected a passing corpus run')
    inputs.mkdir()
    samples = []
    require(len(reference['cases']) == len(plan) > 0, 'Case count mismatch')
    for index, case in enumerate(reference['cases']):
        key = case['id']
        source = (baseline / case['paths']['skill']).resolve()
        require(re.fullmatch('[a-z0-9-]+', key) and source.is_relative_to(baseline), 'Invalid fixture')
        html = (source / 'capture/paper.html').read_bytes()
        require(digest(html) == case['inputSha256'], 'Capture differs from parity run')
        path = inputs / f'{index:03}-{key}.html'
        meta = read(source / 'capture/paper.html.json')
        meta['htmlFile'] = path.name
        path.write_bytes(html)
        path.with_suffix('.html.json').write_text(json.dumps(meta), encoding='utf-8')
        attempt = read(source / 'paper.md.report.json')['attempts'][-1]
        raw = Path(attempt['markdown']).resolve()
        require(raw.is_relative_to(source), 'Invalid retained extraction')
        samples.append((case, path, digest(raw.read_bytes())))
    return samples


def verify(dest, sample, engine, images, expected):
    case, source, raw = sample
    note = dest / source.with_suffix('.md').name
    report = read(note.with_suffix('.md.report.json'))
    require(report['outputWritten'] and len(report['attempts']) == 1, 'Unexpected capture or fallback')
    attempt = report['attempts'][0]
    require(attempt.get('converter', {'engine': 'typescript'})['engine'] == engine, 'Wrong converter')
    require(attempt['quality']['passed'] and digest(Path(attempt['markdown']).read_bytes()) == raw,
            'Extraction differs from retained TypeScript output')
    require(digest(Path(attempt['html']).read_bytes()) == case['inputSha256'], 'Imported HTML changed')
    md = note.read_bytes()
    inventory = report['integrity']
    require(digest(md) == inventory['markdownSha256'], 'Invalid note hash')
    assets = {}
    for item in inventory['files']:
        path = (dest / unquote(item['path'])).resolve()
        require(path.parent.parent == dest and digest(path.read_bytes()) == item['sha256'], 'Invalid image')
        assets[path.name] = item['sha256']
        md = md.replace(item['path'].encode(), ('images/' + path.name).encode())
    require(len(assets) == len(inventory['files']) and
            assets == ({f['name']: f['sha256'] for f in case['files']} if images else {}), 'Wrong assets')
    key = case['id'], images
    value = (digest(md), attempt['quality'], inventory['metrics'])
    require(value == expected.setdefault(key, value), f'Different Markdown or checks for {key}')
    return dict(id=case['id'], extractedSha256=raw, normalizedSha256=value[0], images=len(assets))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('corpus', type=Path)
    parser.add_argument('baseline', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--rounds', type=int, default=5)
    parser.add_argument('--images', action='store_true', help='Also time full directory saves with image replay')
    args = parser.parse_args()
    require(1 <= args.rounds <= 20, 'Invalid rounds')
    output = args.output.resolve()
    plan, bodies, _, routes, _ = load(args.corpus.resolve())
    output.mkdir(parents=True, exist_ok=False)
    inputs = output / 'inputs'
    samples = prepare(args.baseline.resolve(), inputs, plan)
    scenarios = ['cold', 'warm', 'batch'] + (['images'] if args.images else [])
    records, expected, requests = [], {}, []
    with fixture_server(bodies, requests) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        for i in range(args.rounds):
            for j, scenario in enumerate(scenarios):
                offset = (i + j) % len(ENGINES)
                for engine in ENGINES[offset:] + ENGINES[:offset]:
                    env = dict(os.environ, PAPER_CLIPPER_CONVERTER=engine, PAPER_CLIPPER_IMAGE_ENGINE='rust',
                               PAPER_CLIPPER_IMAGE_CACHE='off', PAPER_TEST_PORT=str(server.server_port),
                               NODE_OPTIONS=(os.environ.get('NODE_OPTIONS', '') + ' ' + OFFLINE).strip())
                    dest = output / f'{i+1}-{scenario}-{engine}'
                    requests.clear()
                    elapsed = peak = 0
                    groups = [[sample] for sample in samples] if scenario == 'cold' else [samples]
                    details = []
                    for group in groups:
                        source = group[0][1] if scenario == 'cold' else inputs
                        cmd = ['node', DRIVER, scenario, source, dest, str((i + 1) % len(samples))]
                        result, ms, rss = measure_group(cmd, env, warm=scenario == 'warm')
                        require(result['count'] == len(group), 'Incomplete import')
                        elapsed += ms
                        peak = max(peak, rss)
                        for sample in group:
                            detail = verify(dest, sample, engine, scenario == 'images', expected)
                            if scenario == 'cold':
                                detail.update(ms=ms, peakBytes=rss)
                            details.append(detail)
                    require(Counter(requests) == Counter(routes if scenario == 'images' else []),
                            'Missing or unexpected replay requests')
                    row = dict(round=i+1, scenario=scenario, engine=engine, ms=elapsed, peakBytes=peak,
                               requests=len(requests), cases=details)
                    records.append(row)
                    with (output / 'measurements.jsonl').open('a', encoding='utf-8') as log:
                        log.write(json.dumps(row) + '\n')
                    print(i+1, scenario, engine, round(elapsed / 1000, 3), round(peak / 2**20, 1), flush=True)
        server.shutdown()
    summary = {}
    for scenario in scenarios:
        summary[scenario] = {}
        for engine in ENGINES:
            rows = [r for r in records if r['scenario'] == scenario and r['engine'] == engine]
            summary[scenario][engine] = dict(medianMs=statistics.median(r['ms'] for r in rows),
                                             peakMiB=max(r['peakBytes'] for r in rows) / 2**20)
    data = dict(status='passed', rounds=args.rounds, papers=len(samples), summary=summary, measurements=records)
    (output / 'results.json').write_text(json.dumps(data, indent=2) + '\n', encoding='utf-8')


if __name__ == '__main__':
    main()
