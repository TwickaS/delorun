/**
 * A forwarder the journey runs with plain Node, inside its containers and on the computer that runs the spec: it
 * listens once per named port and pipes every connection to the same port of one target. Each end is an address or host
 * name, where the port is a TCP port, or `unix:<directory>`, where the port names the Unix socket
 * `<directory>/<port>.sock`.
 *
 * The gateway container runs it from its external interface to the computer that runs the spec: to the name Docker
 * Desktop gives that computer, or to a directory of sockets, behind each of which a forwarder on that computer pipes to
 * its loopback address. The journey container runs it from its loopback address to the gateway, so the launcher's
 * loopback channel and log origins and the model's base URL reach the spec's servers and nothing else.
 *
 * It prints one `forwarding` line per port once that port listens.
 *
 * `node forward.mjs <listen address | unix:directory> <target host | unix:directory> <port>...`
 */
import { connect, createServer } from 'node:net'

const UNIX = 'unix:'

/**
 * One port of one end, as `net` takes it.
 * @param {string} end - an address or host name, or `unix:<directory>`.
 * @param {number} port - the port.
 * @returns {{ path: string } | { host: string, port: number }} the socket path or the TCP address.
 */
function endpoint(end, port) {
  return end.startsWith(UNIX) ? { path: `${end.slice(UNIX.length)}/${String(port)}.sock` } : { host: end, port }
}

const [listen, target, ...ports] = process.argv.slice(2)
if (listen === undefined || target === undefined || ports.length === 0) {
  process.stderr.write('usage: node forward.mjs <listen address | unix:directory> <target host | unix:directory> <port>...\n')
  process.exit(2)
}
for (const port of ports.map(Number)) {
  const server = createServer((inbound) => {
    const outbound = connect(endpoint(target, port))
    inbound.pipe(outbound)
    outbound.pipe(inbound)
    // Either side's failure closes both, so a refused target looks to the client like a closed connection.
    inbound.on('error', () => outbound.destroy())
    outbound.on('error', () => inbound.destroy())
  })
  server.listen(endpoint(listen, port), () => process.stdout.write(`forwarding ${listen}:${String(port)} to ${target}:${String(port)}\n`))
}
