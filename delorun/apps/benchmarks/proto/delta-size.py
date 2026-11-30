#!/usr/bin/env python3
"""Stage 1 `measure`: what an update that shipped only the changed files would download.

Usage: python3 -I delorun/apps/benchmarks/proto/delta-size.py <old files.json> <new files.json> <new archive .tar.gz> <scratch dir>

Compares two signed file lists (`delorun.<...>.files.json`, entries with path, sha256 and mode), extracts the files
that are new or changed in the new list from the new runtime archive into the scratch directory, and prints their
count, their bytes and the size of a gzip-9 tar of them (the archives' own compression level). It writes the list of
changed paths to `<scratch dir>/changed.txt`. The scratch directory must be empty or absent.
"""
import json
import os
import subprocess
import sys


def files_of(path):
    with open(path, encoding='utf-8') as handle:
        return {entry['path']: entry for entry in json.load(handle)['signed']['files']}


old_list, new_list, archive, scratch = sys.argv[1:5]
old, new = files_of(old_list), files_of(new_list)
changed = [path for path, entry in new.items() if path not in old or old[path]['sha256'] != entry['sha256'] or old[path]['mode'] != entry['mode']]
removed = [path for path in old if path not in new]
added = [path for path in changed if path not in old]
os.makedirs(scratch, exist_ok=False)
listing = os.path.join(scratch, 'changed.txt')
with open(listing, 'w', encoding='utf-8') as handle:
    handle.writelines(path + '\n' for path in changed)
tree = os.path.join(scratch, 'tree')
os.makedirs(tree)
subprocess.run(['tar', '-xzf', archive, '-C', tree, '-T', listing], check=True)
tar = subprocess.Popen(['tar', '-cf', '-', '-C', tree, '-T', listing], stdout=subprocess.PIPE)
gzip = subprocess.run(['gzip', '-9'], stdin=tar.stdout, stdout=subprocess.PIPE, check=True)
tar.wait()
print(f'files in the new list: {len(new)}')
print(f'changed or added: {len(changed)} ({len(added)} added), {sum(new[p]["length"] for p in changed)} bytes')
print(f'removed: {len(removed)}')
print(f'gzip-9 tar of the changed files: {len(gzip.stdout)} bytes ({len(gzip.stdout) / 2**20:.1f} MiB)')
print(f'the new archive: {os.path.getsize(archive)} bytes ({os.path.getsize(archive) / 2**20:.1f} MiB)')
