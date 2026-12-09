/**
 * A device pairs and reaches the harness. Remote access is turned on with `delorun reach on tailscale --yes` while
 * Delorun is stopped, against a stand-in `tailscale` first on the root's `PATH`, so the CLI and the Host run today's
 * reach code unchanged; the Host then has the stand-in serve its reach listener. A stand-in phone (the reach denial
 * spec's `Phone`) talks to that listener with the `Host` `tailscaled` forwards. The person opens the approval window in
 * the studio, the phone asks to pair, and the person approves its card on the computer with the 8-digit code the phone
 * shows (the one prompt); the home accepts the code only when it computes the same one. The phone signs in with its
 * key, lists the chats, creates one in a workspace the person added and sends a prompt that the model answers. After a restart the phone signs in again
 * with the same key. Once the person removes it with `delorun devices remove`, its next call is refused and it cannot
 * sign in again.
 *
 * Tailscale's local API has no stand-in, so the Host never marks the phone as a tailnet device: it is admitted on its
 * approved key alone.
 *
 * @module @delorun/shake/scenarios/device-pairs
 */
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { json, matchCodeOf, Phone, type Reply } from '../src/standins/phone.ts'
import { scenario, text } from '../src/scenario.ts'
import { standinBin } from '../src/fixtures/home.ts'
import { installTailscale } from '../src/standins/tailscale.ts'
import { rpcBody, rpcValue, sessionIdOf } from '../src/studio-client.ts'
import { expectSuccess } from '../src/harness/processes.ts'

/** This computer's `ts.net` name, and the address Tailscale serves the studio at. */
const HOST = 'home.example.ts.net'
const ADDRESS = `https://${HOST}`
const SERVE_PORT = 443

/** The workspace the person adds for the phone's chat, in the root's home. */
const WORKSPACE = 'from-phone'

/** The phone's name, which its card shows. */
const LABEL = 'Shake phone'

/** The phone's message and the model's answer. */
const MESSAGE = 'Hello from my phone.'
const ANSWER = 'Hello, phone.'

/** How long the answer may take to reach the chat. */
const ANSWER_TIMEOUT_MS = 60_000

/**
 * One unary RPC the phone sends on the reach listener.
 * @param phone - the phone.
 * @param method - the endpoint.
 * @param request - its request.
 * @param argument - the parameter's name.
 * @returns the reply, and its value when it answered one.
 */
async function call(phone: Phone, method: string, request: Readonly<Record<string, unknown>>, argument = 'request'): Promise<{ readonly reply: Reply, value(): unknown }> {
  const rpcId = randomUUID()
  const reply = await phone.send('POST', `/api/${method}`, rpcBody(method, request, rpcId, argument))
  return { reply, value: () => rpcValue(method, rpcId, JSON.parse(reply.body)) }
}

export default scenario({
  id: 'device-pairs',
  title: 'A device pairs with one approval, uses the harness, stays paired across a restart and is refused once removed',
  sets: ['pr'],
  prompts: 1,
  model: [text(ANSWER)],
  async run({ home, delorun, person, restart, studio, step, log }) {
    const tailscale = installTailscale(standinBin(home.root), HOST)

    step('the person turns remote access on over Tailscale; the restarted Host has Tailscale serve its reach listener')
    await restart(async () => {
      const on = await delorun(['reach', 'on', 'tailscale', '--yes'])
      expectSuccess(on, '`delorun reach on tailscale --yes`')
      log(on.lines.map(line => line.text).join('\n'))
    })
    const port = tailscale.servedPort(SERVE_PORT)
    assert.ok(port !== undefined, `Tailscale serves nothing to a loopback port on ${String(SERVE_PORT)}: ${JSON.stringify(tailscale.config())}; calls ${JSON.stringify(tailscale.calls())}`)
    assert.ok(tailscale.calls().every(args => !args.includes('sudo')), 'a tailscale call went through sudo')
    const phone = new Phone(() => port, ADDRESS)
    const signedOut = json(await phone.send('GET', '/'))
    assert.equal(signedOut.error, 'NOT_SIGNED_IN', `before pairing the listener answered ${JSON.stringify(signedOut)}`)

    step('the person opens the approval window; the phone asks to pair and the person approves it with the code it shows')
    let give: (code: string) => void = () => {}
    person.expect('device', new RegExp(`^${LABEL} `, 'u')).answer(new Promise<string>((resolve) => { give = resolve }))
    const opened = await studio.post('/auth/devices/window', {})
    assert.equal(opened.status, 200, `the approval window did not open: ${JSON.stringify(opened)}`)
    const deviceNonce = randomBytes(16).toString('base64url')
    const asked = await phone.send('POST', '/auth/device/request', { v: 1, devicePublicKey: phone.jwk, deviceNonce, label: LABEL, platform: 'Shake' })
    assert.equal(asked.status, 201, `the pairing request was refused: ${asked.body}`)
    const accepted = json(asked) as { requestId: string, requestSecret: string, homePublicKey: string, homeNonce: string }
    give(await matchCodeOf({ homePublicKey: accepted.homePublicKey, deviceId: await phone.deviceId(), homeNonce: accepted.homeNonce, deviceNonce, address: ADDRESS }))
    let state = ''
    for (const deadline = Date.now() + 15_000; state !== 'approved' && Date.now() < deadline;) {
      state = String(json(await phone.send('GET', `/auth/device/request/${accepted.requestId}`, undefined, { authorization: `Delorun-Request ${accepted.requestSecret}` })).state)
      if (state !== 'approved') await new Promise(resolve => setTimeout(resolve, 250))
    }
    assert.equal(state, 'approved', 'the home did not approve the phone with the code it shows')
    const session = await phone.signIn()
    assert.equal(session.status, 201, `the approved phone could not sign in: ${session.body}`)

    step('the phone lists the chats, starts one in a workspace the person added and sends a prompt; the model answers it')
    // A device may start a chat only in a known workspace; anywhere else needs the person's unlock.
    const workspace = join(home.root.home, WORKSPACE)
    mkdirSync(workspace, { recursive: true })
    await studio.remote('workspace/create', { request: { path: workspace } })
    const listed = await call(phone, 'session/list', {}, '_request')
    assert.equal(listed.reply.status, 200, `session/list: ${listed.reply.body}`)
    listed.value()
    const created = await call(phone, 'session/create', { cwd: workspace })
    assert.equal(created.reply.status, 200, `session/create: ${created.reply.body}`)
    const sessionId = sessionIdOf(created.value())
    const prompted = await call(phone, 'session/prompt', { requestId: randomUUID(), sessionId, mode: 'queue', content: [{ type: 'text', text: MESSAGE }] })
    assert.equal(prompted.reply.status, 200, `session/prompt: ${prompted.reply.body}`)
    prompted.value()
    let history = ''
    for (const deadline = Date.now() + ANSWER_TIMEOUT_MS; !history.includes(ANSWER) && Date.now() < deadline;) {
      history = await studio.history(sessionId)
      if (!history.includes(ANSWER)) await new Promise(resolve => setTimeout(resolve, 500))
    }
    assert.ok(history.includes(MESSAGE) && history.includes(ANSWER), `the phone's chat holds:\n${history}`)
    assert.ok((await studio.chats()).includes(sessionId), 'the studio does not list the phone\'s chat')

    step('after a restart the phone is still paired: it signs in again with its key')
    await restart()
    assert.equal(tailscale.servedPort(SERVE_PORT), port, 'the restarted Host serves another listener port')
    const again = await phone.signIn()
    assert.equal(again.status, 201, `the phone could not sign in after the restart: ${again.body}`)
    assert.equal((await call(phone, 'session/list', {}, '_request')).reply.status, 200, 'the phone could not list the chats after the restart')

    step('the person removes the phone; its next call is refused and it cannot sign in again')
    const removed = await delorun(['devices', 'remove', await phone.deviceId()])
    expectSuccess(removed, '`delorun devices remove`')
    log(removed.lines.map(line => line.text).join('\n'))
    const refused = await call(phone, 'session/list', {}, '_request')
    assert.equal(json(refused.reply).error, 'NOT_SIGNED_IN', `the removed phone's call answered ${String(refused.reply.status)} ${refused.reply.body}`)
    const shut = await phone.signIn()
    assert.equal(json(shut).error, 'DEVICE_NOT_TRUSTED', `the removed phone's sign-in answered ${String(shut.status)} ${shut.body}`)
  },
})
