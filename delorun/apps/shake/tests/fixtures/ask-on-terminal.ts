/**
 * A command that asks on its terminal as Delorun's CLI does: only when standard input and output are a terminal, a
 * `[y/N]` question, then a typed answer ending in `: `. It prints what it was told and exits 0 on yes, 1 on no, and 2
 * when it has no terminal.
 */
import { createInterface } from 'node:readline/promises'

if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) {
  process.stdout.write('no terminal\n')
  process.exit(2)
}
const terminal = createInterface({ input: process.stdin, output: process.stdout })
const apply = await terminal.question(`Apply ${process.argv[2] ?? 'c1'}? [y/N] `)
if (!/^y(es)?$/iu.test(apply.trim())) {
  terminal.close()
  process.stdout.write('declined\n')
  process.exit(1)
}
const code = await terminal.question('Type the code the device shows: ')
terminal.close()
process.stdout.write(`applied with ${code.trim()}\n`)
