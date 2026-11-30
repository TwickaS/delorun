// Stage 1 `sandbox` prototype (proto/sandbox, never main): the lockfile check a confined fetch runs first. The lockfile
// is a file the agent controls, and every resolution in it is a download the fetch will make, so each must come from an
// allowed host. It reads pnpm-lock.yaml's `resolution:` lines (pnpm writes each on one line) and refuses:
//   - a `tarball:` whose host is not in the allowed list (the registry, plus any host named with --allow);
//   - a `type: git` or `type: directory` resolution (a git host or a folder outside the store);
//   - a resolution line it cannot read;
//   - an importer's `link:` version whose target leaves the copy (workspace links inside it are normal), and any
//     `file:` version (a folder or tarball outside the store).
// An entry with only `integrity:` comes from the configured registry, which the fetch sets itself.
//
//   node lockfile-hosts.mjs <pnpm-lock.yaml> [--allow <host>]...
// Prints one JSON line { entries, registry, tarballs: {host: count}, refused: [...] } and exits 1 when anything is refused.
import { readFileSync } from 'node:fs'
import { posix } from 'node:path'

const [file, ...rest] = process.argv.slice(2)
const allowed = new Set(['registry.npmjs.org'])
for (let i = 0; i < rest.length; i++) if (rest[i] === '--allow' && rest[i + 1]) allowed.add(rest[++i])

const report = { entries: 0, registry: 0, tarballs: {}, refused: [] }
const lines = readFileSync(file, 'utf8').split('\n')
let section = ''
let importer = '.'
lines.forEach((line, index) => {
  const top = /^([a-zA-Z]+):/u.exec(line)
  if (top !== null) section = top[1]
  if (section === 'importers') {
    const key = /^  ('?)([^\s'][^']*)\1:\s*$/u.exec(line)
    if (key !== null) importer = key[2]
  }
  const linked = /^\s+version: (link|file):(.+)$/u.exec(line)
  if (linked !== null) {
    const target = posix.normalize(posix.join(importer, linked[2].trim()))
    if (linked[1] === 'file') report.refused.push({ line: index + 1, why: `file: version ${linked[2].trim()}` })
    else if (target === '..' || target.startsWith('../') || posix.isAbsolute(linked[2].trim())) report.refused.push({ line: index + 1, why: `link outside the copy ${linked[2].trim()}` })
    return
  }
  const match = /^\s+resolution: \{(.*)\}\s*$/u.exec(line)
  if (match === null) {
    if (/^\s+resolution:/u.test(line)) report.refused.push({ line: index + 1, why: 'unreadable resolution' })
    return
  }
  report.entries++
  const body = match[1]
  const type = /(?:^|, )type: ([a-z]+)/u.exec(body)?.[1]
  const tarball = /(?:^|, )tarball: ([^,}\s]+)/u.exec(body)?.[1]
  if (type !== undefined) { report.refused.push({ line: index + 1, why: `type ${type}` }); return }
  if (tarball === undefined) { report.registry++; return }
  let host
  try { host = new URL(tarball).host } catch { report.refused.push({ line: index + 1, why: 'unreadable tarball URL' }); return }
  report.tarballs[host] = (report.tarballs[host] ?? 0) + 1
  if (!allowed.has(host) || !tarball.startsWith('https://')) report.refused.push({ line: index + 1, why: `tarball host ${host}` })
})
process.stdout.write(`${JSON.stringify(report)}\n`)
process.exit(report.refused.length === 0 ? 0 : 1)
