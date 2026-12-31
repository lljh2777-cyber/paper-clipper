"""Offline archive benchmark. Input: a successful --corpus parity run, never a live Vault."""
import argparse
import ctypes
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import statistics
import subprocess
import time
import zipfile

ROOT = Path(__file__).resolve().parents[2]
NATIVE = ROOT / 'rust/target/release' / ('paper-archive.exe' if os.name == 'nt' else 'paper-archive')
REFERENCE = ROOT / 'rust/bench/reference.mjs'


def require(value, detail):
    if not value:
        raise ValueError(detail)


def measure(command):
    """One fresh process. Record the OS peak rather than sampling the working set."""
    if os.name != 'nt':
        command = ['/usr/bin/time', '-f', '%M', *command]
    start = time.perf_counter_ns()
    with subprocess.Popen(command, cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as proc:
        stdout, stderr = proc.communicate()
        elapsed = (time.perf_counter_ns() - start) / 1_000_000
        if proc.returncode:
            raise RuntimeError(f'{command[0]} failed ({proc.returncode}): {stderr[:300]!r} {stdout[:180]!r}')
        if os.name == 'nt':
            # PROCESS_MEMORY_COUNTERS starts with two DWORDs followed by eight SIZE_T fields.
            class Memory(ctypes.Structure):
                _fields_ = [('size', ctypes.c_uint32), ('faults', ctypes.c_uint32),
                            ('peak', ctypes.c_size_t), ('rest', ctypes.c_size_t * 7)]
            memory = Memory()
            memory.size = ctypes.sizeof(memory)
            ok = ctypes.windll.psapi.GetProcessMemoryInfo(
                ctypes.c_void_p(proc._handle), ctypes.byref(memory), memory.size)
            require(ok and memory.peak, 'Cannot measure peak working set')
            peak = memory.peak
        else:
            peak = int(stderr.splitlines()[-1]) * 1024
    return json.loads(stdout), elapsed, peak


def digest(data):
    return hashlib.sha256(data).hexdigest()


def files(folder):
    result = {}
    for path in folder.rglob('*'):
        require(not path.is_symlink(), 'Linked fixture')
        if path.is_file():
            result[path.relative_to(folder).as_posix()] = digest(path.read_bytes())
    return result


def zip_files(archive, name):
    with zipfile.ZipFile(archive) as z:
        entries = [i for i in z.infolist() if not i.is_dir()]
        require(all(i.filename.startswith(name + '/') for i in entries), 'Wrong ZIP root')
        items = {i.filename[len(name)+1:]: digest(z.read(i)) for i in entries}
        require(len(items) == len(entries), 'Duplicate ZIP entries')
        return items


def offline(report):
    # The native command never issues requests. Recovery URLs and eligibility
    # are owned by the existing publisher policy. Compare every local field.
    result = {k: v for k, v in report.items() if k not in ('source', 'repairable')}
    result['files'] = [{k: v for k, v in f.items() if k != 'url'} for f in report['files']]
    return result


def verify_inputs(run, cases, dest):
    library = dest / 'library'
    rows = []
    for case in cases:
        folder = run / case['paths']['extension']
        expected = files(folder)
        for layout in ('extension', 'cli', 'skill'):
            path = run / case['paths'][layout]
            reference = measure(['node', 'scripts/check-paper.mjs', path, '--json'])[0]
            native = measure([NATIVE, 'check', path])[0]
            require(offline(reference) == native and native['status'] == 'pass', (case['id'], layout))
        saved = measure([NATIVE, 'archive', folder, library])[0]
        require(saved['status'] == 'saved' and files(library / folder.name) == expected, 'Copy mismatch')
        duplicate = measure([NATIVE, 'archive', folder, library])[0]
        require(duplicate['status'] == 'duplicate' and duplicate['matches'] == [folder.name], 'Deduplication failed')
        lookup = measure([NATIVE, 'find', library, 'doi: ' + case['identity']['doi'].upper()])[0]
        require(lookup == duplicate and files(library / folder.name) == expected, 'Changed duplicate')
        rows.append({'id': case['id'], 'files': len(expected), 'images': len(native['files']),
                     'bytes': native['bytes'], 'checks': 3, 'duplicate': True, 'hashes': expected})
    return rows


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('run', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--rounds', type=int, default=3)
    args = parser.parse_args()
    run, dest = args.run.resolve(), args.output.resolve()
    report = json.loads((run / 'report.json').read_bytes())
    cases = report['cases']
    require(report['status'] == 'passed' and report['mode'] == 'corpus' and len(cases) == 8,
            'Expected a passed eight-paper corpus run')
    require(args.rounds >= 1 and NATIVE.is_file(), 'Build paper-archive in release mode first')
    require(dest.is_relative_to(ROOT / 'output') and not dest.is_relative_to(run), 'Use a fresh output subfolder')
    for c in cases:
        require(re.fullmatch(r'[A-Za-z0-9_-]+', c['id']), 'Invalid corpus ID')
        for layout in ('extension', 'cli', 'skill'):
            require((run / c['paths'][layout]).resolve().is_relative_to(run), 'Invalid fixture path')
    dest.mkdir(parents=True, exist_ok=False)
    rows = verify_inputs(run, cases, dest)
    paths = [run / item['paths']['extension'] for item in cases]
    print('Local reports, folder copies and DOI checks passed', flush=True)
    samples = []
    for trial in range(args.rounds):
        for mode in ('check', 'zip'):
            results = {}
            for impl in (('node', 'rust') if trial % 2 == 0 else ('rust', 'node')):
                cmd = ['node', REFERENCE, mode] if impl == 'node' else [NATIVE, mode]
                if mode == 'check':
                    data, ms, peak = measure([*cmd, *paths])
                    results[impl] = [offline(x) for x in data] if impl == 'node' else data
                else:
                    ms = peak = 0
                    for path, row in zip(paths, rows):
                        target = dest / f'{trial+1}-{impl}-{row["id"]}.zip'
                        data, duration, rss = measure([*cmd, path, target])
                        require(data['status'] == 'saved', 'Packing failed')
                        ms += duration
                        peak = max(peak, rss)
                        require(zip_files(target, path.name) == row['hashes'], f'Bad ZIP {target.name}')
                samples.append({'round': trial+1, 'mode': mode, 'engine': impl, 'ms': round(ms, 2),
                                'peakMiB': round(peak / 1048576, 2)})
                print(samples[-1], flush=True)
            if mode == 'check':
                require(results['node'] == results['rust'], 'Different batch reports')
    for path, row in zip(paths, rows):
        require(files(path) == row['hashes'], f'Fixture changed: {path.name}')
    summary = []
    for mode in ('check', 'zip'):
        for impl in ('node', 'rust'):
            data = [s for s in samples if s['mode'] == mode and s['engine'] == impl]
            summary.append({'mode': mode, 'engine': impl, 'medianMs': statistics.median(s['ms'] for s in data),
                            'maxPeakMiB': max(s['peakMiB'] for s in data)})
    result = {'status': 'passed', 'input': run.name, 'rounds': args.rounds, 'cases': rows,
              'system': platform.system(), 'architecture': platform.machine(),
              'node': subprocess.check_output(['node', '--version'], text=True).strip(),
              'releaseSha256': digest(NATIVE.read_bytes()), 'summary': summary, 'samples': samples}
    with (dest / 'results.json').open('x', encoding='utf-8') as f:
        json.dump(result, f, ensure_ascii=False, indent=2)
    print(summary)


if __name__ == '__main__':
    main()
