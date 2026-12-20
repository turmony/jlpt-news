// Cross-platform Python runner for npm scripts (avoids the Windows Store python3 stub).
import {spawnSync} from 'node:child_process';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

export function findPython() {
  if (process.env.JLPT_PYTHON) return process.env.JLPT_PYTHON;
  const candidates = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
  for (const cmd of candidates) {
    const probe = spawnSync(cmd, ['-c', 'import sys; print(sys.version_info[0])'], {encoding: 'utf8'});
    if (probe.status === 0 && probe.stdout.trim() === '3') return cmd;
  }
  throw new Error('Python 3 was not found on PATH (set JLPT_PYTHON to specify its path)');
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const python = findPython();
  const res = spawnSync(python, process.argv.slice(2), {stdio: 'inherit'});
  process.exit(res.status ?? 1);
}
