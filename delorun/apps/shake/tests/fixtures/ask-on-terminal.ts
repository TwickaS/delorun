/**
 * A command that asks on its terminal as Delorun's CLI does: only when standard input and output are a terminal, a
 * `[y/N]` question, then a typed answer ending in `: `. It prints what it was told and exits 0 on yes, 1 on no, and 2
 * when it has no terminal.
 *
 * With `clack` as its argument it draws a prompt as clack does instead: `◆` while active, a redraw with the typed value,
 * `▲` when it refuses a value that is not 8 digits, and `◇` once it takes one. With `size` it prints its terminal's size.
 */
import { createInterface } from 'node:readline/promises'

if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) {
  process.stdout.write('no terminal\n')
  process.exit(2)
}
if (process.argv[2] === 'size') {
  process.stdout.write(`size ${String(process.stdout.columns)}x${String(process.stdout.rows)}\n`)
  process.exit(0)
}
const terminal = createInterface({ input: process.stdin, output: process.stdout })
if (process.argv[2] === 'clack') {
  const pause = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))
  let mark = '◆'
  for (;;) {
    const value = (await terminal.question(`${mark}  Type the 8-digit code\n│  `)).trim()
    // clack redraws the active prompt with the value before it checks it.
    process.stdout.write(`◆  Type the 8-digit code\n│  ${value}\n`)
    await pause(400)
    if (/^\d{8}$/u.test(value)) {
      process.stdout.write(`◇  Type the 8-digit code\n│  ${value}\n`)
      terminal.close()
      process.stdout.write(`took ${value}\n`)
      process.exit(0)
    }
    mark = '▲'
  }
}
const apply = await terminal.question(`Apply ${process.argv[2] ?? 'c1'}? [y/N] `)
if (!/^y(es)?$/iu.test(apply.trim())) {
  terminal.close()
  process.stdout.write('declined\n')
  process.exit(1)
}
const code = await terminal.question('Type the code the device shows: ')
terminal.close()
process.stdout.write(`applied with ${code.trim()}\n`)
