/**
 * A stand-in phone for reach tests: a P-256 device key, and the requests a phone's browser sends on a reach listener,
 * with the `Host` that `tailscaled` forwards and the reach address's `Origin` on a state change. The reach denial spec
 * and shake's `device-pairs` scenario both drive one; neither talks to a real Tailscale.
 *
 * @module @delorun/shake/standins/phone
 */
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http'
// @ts-expect-error -- the sign-in page's browser module is JavaScript without declarations.
import { deviceIdOf, matchCodeOf as matchCodeOfModule, signInMessage } from '@delorun/home-auth/assets/sign-in.js'

/** One reply. */
export interface Reply {
  readonly status: number
  readonly headers: IncomingHttpHeaders
  readonly body: string
}

/**
 * Send one request to a port with exactly these headers.
 * @param port - the port on `127.0.0.1`.
 * @param method - the method.
 * @param path - the target.
 * @param headers - the headers, `host` included.
 * @param body - a JSON body.
 * @returns the reply.
 */
export function send(port: number, method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const text = body === undefined ? undefined : JSON.stringify(body)
    const request = httpRequest({
      host: '127.0.0.1', port, method, path, setHost: false, agent: false,
      headers: { ...headers, ...(text === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) }) },
    }, (response) => {
      let received = ''
      response.setEncoding('utf8')
      response.on('data', (chunk: string) => { received += chunk })
      response.on('end', () => { resolve({ status: response.statusCode ?? 0, headers: response.headers, body: received }) })
    })
    request.on('error', reject)
    request.end(text)
  })
}

/**
 * A reply's JSON body.
 * @param reply - the reply.
 * @returns the parsed object.
 */
export function json(reply: Reply): Record<string, unknown> {
  return JSON.parse(reply.body) as Record<string, unknown>
}

/** What both sides compute the match code from. */
export interface MatchCodeInput {
  readonly homePublicKey: string
  readonly deviceId: string
  readonly homeNonce: string
  readonly deviceNonce: string
  readonly address: string
}

/**
 * The 8-digit match code, as the sign-in page's browser module computes it on the phone.
 * @param input - the home's key and nonce, the device id and nonce, and the reach address.
 * @returns the code.
 */
export function matchCodeOf(input: MatchCodeInput): Promise<string> {
  return matchCodeOfModule(input) as Promise<string>
}

/** The phone: a device key and the requests it sends on the reach listener. */
export class Phone {
  readonly keys = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  readonly jwk = this.keys.publicKey.export({ format: 'jwk' }) as { kty: string; crv: string; x: string; y: string }
  cookie: string | undefined
  private readonly port: () => number
  /** The reach address, `https://<host>`. */
  readonly address: string
  /** The host `tailscaled` forwards. */
  readonly host: string

  /**
   * @param port - the reach listener's port, read when each request is sent.
   * @param address - the reach address, `https://<host>`.
   */
  constructor(port: () => number, address: string) {
    this.port = port
    this.address = address
    this.host = new URL(address).host
  }

  async deviceId(): Promise<string> {
    return deviceIdOf(this.jwk) as Promise<string>
  }

  send(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
    return send(this.port(), method, path, { host: this.host, ...(this.cookie === undefined ? {} : { cookie: this.cookie }), ...(method === 'POST' ? { origin: this.address } : {}), ...headers }, body)
  }

  async signIn(key: KeyObject = this.keys.privateKey): Promise<Reply> {
    const deviceId = await this.deviceId()
    const challenge = await this.send('POST', '/auth/device/challenge', { deviceId })
    if (challenge.status !== 200) return challenge
    const value = json(challenge).challenge as string
    const signature = sign('sha256', signInMessage(this.address, value) as Uint8Array, { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')
    const session = await this.send('POST', '/auth/session', { deviceId, challenge: value, signature })
    const cookie = session.headers['set-cookie']?.[0]
    if (cookie !== undefined) this.cookie = cookie.split(';')[0]
    return session
  }
}
