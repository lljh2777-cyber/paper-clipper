"""Check long, offline directory imports with a fresh worker per directory."""
import argparse
import json
import os
from pathlib import Path
import threading

from cli import OFFLINE
from compare import require
from downloads import fixture_server, load, measure_group
from startup import DRIVER, ENGINES, prepare, read, verify


def repeat(samples, dest, count):
    dest.mkdir()
    copies = []
    for index in range(count):
        case, source, raw = samples[index % len(samples)]
        copy = dest / f"{index:05}-{case['id']}.html"
        meta = read(source.with_suffix('.html.json'))
        meta['htmlFile'] = copy.name
        copy.write_bytes(source.read_bytes())
        copy.with_suffix('.html.json').write_text(json.dumps(meta), encoding='utf-8')
        copies.append((case, copy, raw))
    return copies


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('corpus', type=Path)
    parser.add_argument('baseline', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--engine', choices=ENGINES, default='rust')
    parser.add_argument('--counts', type=int, nargs='+', default=[100, 500])
    args = parser.parse_args()
    require(len(set(args.counts)) == len(args.counts) and all(1 <= n <= 1000 for n in args.counts),
            'Supply distinct directory sizes between 1 and 1000')
    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=False)
    samples = prepare(args.baseline.resolve(), output / 'source', load(args.corpus.resolve())[0])
    expected, requests, records = {}, [], []
    with fixture_server({}, requests) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        env = dict(os.environ, PAPER_CLIPPER_CONVERTER=args.engine, PAPER_CLIPPER_IMAGE_CACHE='off',
                   PAPER_TEST_PORT=str(server.server_port),
                   NODE_OPTIONS=(os.environ.get('NODE_OPTIONS', '') + ' ' + OFFLINE).strip())
        for count in args.counts:
            source, dest = output / f'inputs-{count}', output / f'saved-{count}'
            copies = repeat(samples, source, count)
            # Count only sequentially published notes. Avoid rescanning a growing
            # directory or parsing the live checkpoint in the sampling thread.
            notes = [dest / path.with_suffix('.md').name for _, path, _ in copies]
            trend = []

            def observe(resident):
                completed = trend[-1]['completed'] if trend else 0
                while completed < count and notes[completed].is_file():
                    completed += 1
                trend.append(dict(completed=completed, rssMiB=resident / 2**20))

            result, ms, rss = measure_group(['node', DRIVER, 'batch', source, dest], env, observe=observe)
            require(result['count'] == count and not requests, 'Incomplete import or unexpected image request')
            [report] = (dest / '_imports').glob('run-*/report.json')
            batch = read(report)
            require(trend and batch['status'] == 'completed' and batch['discovered'] == count and
                    batch['counts'] == dict(success=count, failed=0, skipped=0, incomplete=0) and
                    len(batch['items']) == count, 'Invalid final batch report')
            for item, sample, note in zip(batch['items'], copies, notes, strict=True):
                require(Path(item['input']) == sample[1] and Path(item['output']) == note and
                        item['outputWritten'] and item['status'] == 'success', 'Invalid item')
                saved = read(note.with_suffix('.md.report.json'))
                attempt = saved['attempts'][0]
                require(item['quality'] == attempt['quality'] and item['integrity'] == saved['integrity'] and
                        item.get('converter') == attempt.get('converter'), 'Batch and paper reports differ')
                verify(dest, sample, args.engine, False, expected)
            records.append(dict(papers=count, ms=ms, peakMiB=rss / 2**20, reportBytes=report.stat().st_size,
                                memoryTrend=trend))
            print(args.engine, count, round(ms / 1000, 2), round(rss / 2**20, 1), flush=True)
        server.shutdown()
    summary = dict(status='passed', engine=args.engine, sources=len(samples), measurements=records)
    (output / 'stress.json').write_text(json.dumps(summary, indent=2) + '\n', encoding='utf-8')


if __name__ == '__main__':
    main()
