/**
 * The release workflow's side of contract C18: submit a signed manifest's Rekor v2 `hashedrekord` request to the log
 * (`POST /api/v2/log/entries`, answered with a `TransparencyLogEntry` in protobuf JSON), wait until
 * a listed witness has cosigned a checkpoint at or above the entry's tree size, compute the entry's inclusion proof in
 * that checkpoint's tree from the log's tiles, and assemble the release-log bundle, which must verify before the
 * release is published.
 *
 * @module @delorun/release/log/client
 */
import { createHash } from 'node:crypto'
import { RELEASE_LOG_BUNDLE_SCHEMA, RELEASE_LOG_REQUEST_TIMEOUT_SECONDS, type HashedRekordRequest, type ReleaseLogBundle } from '@delorun/contract-release-log'
import type { RootMetadata } from '@delorun/contract-release-manifest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { z } from 'zod'
import { LogVerificationError, verifyBundle, verifyEntryBody } from '@delorun/release-formats/log/bundle'
import { entryBody, entryRequest } from '@delorun/release-formats/log/entry'
import type { LogEntrySigner } from '@delorun/release-formats/log/entry-keys'
import { parseCheckpoint, splitNote } from '@delorun/release-formats/log/note'
import { inclusionProofFromTiles, TILE_WIDTH } from '@delorun/release-formats/log/tiles'

/** Where the log and the witnessed checkpoints are. */
export interface LogEndpoints {
  /** The log's entry submission URL, Rekor v2's `/api/v2/log/entries`. */
  readonly submit: string
  /** The URL that returns the latest checkpoint with witness cosignatures, as signed-note text. */
  readonly checkpoint: string
  /** The log's tile prefix: the URL below which it serves `tile/<L>/<N>[.p/<W>]` (C2SP `tlog-tiles`). */
  readonly tiles: string
}

/** An int64 in protobuf JSON: a decimal string, and absent when zero. */
const int64 = z.string().regex(/^(?:0|[1-9]\d{0,14})$/u).transform(Number)

/** The `TransparencyLogEntry` fields the bundle keeps. Rekor v2 records no integration time, so it omits the field. */
const Submitted = z.looseObject({ logIndex: int64.optional(), integratedTime: int64.optional(), canonicalizedBody: z.string().min(1) })

/** What the log answered to an entry it accepted: enough to prove that entry later without submitting another. */
export interface LogSubmission {
  /** The request the log accepted. */
  readonly entry: HashedRekordRequest
  /** The entry's index in the log. */
  readonly logIndex: number
  /** The entry's integration time; Rekor v2 records none, so 0. */
  readonly integratedTime: number
  /** The entry's canonical body as the log returned it, base64. */
  readonly body: string
}

/**
 * How a run keeps a log entry across a failure: the entry is the permanent, public part of a release, so a run that
 * fails after the log accepted it proves that entry the next time instead of logging another.
 */
export interface LogKeep {
  /**
   * Called with each signed request and its position before it is submitted, so a run that dies after the log accepted
   * it but before the answer is kept submits these very bytes again, which the log answers as an entry it holds.
   */
  readonly submitting?: (entry: HashedRekordRequest, signer: number) => Promise<void>
  /** Called once the log has accepted an entry, before any checkpoint is asked for, with the request's position. */
  readonly submitted?: (submission: LogSubmission, signer: number) => Promise<void>
  /** An entry the log accepted in an earlier run, to prove in place of a submission, with the request's position. */
  readonly resume?: { readonly submission: LogSubmission, readonly signer: number }
  /**
   * A request an earlier run submitted without keeping the log's answer, with its position: submitted again as it is, in
   * place of a new request at that position, so the log answers it as an entry it holds instead of adding another.
   */
  readonly resubmit?: { readonly entry: HashedRekordRequest, readonly signer: number }
}

/** Rekor v2's answer to a request whose entry it holds: gRPC `ALREADY_EXISTS` (code 6) as HTTP 409, naming the index. */
const EntryExists = z.looseObject({ code: z.literal(6), message: z.string().regex(/^an equivalent entry already exists in the transparency log with index (?:0|[1-9]\d{0,14})$/u) })

/**
 * The index a log names when it answers that it already holds an entry equivalent to the request.
 * @param error - the submission's error.
 * @returns the index, or `undefined` when the error is anything else.
 */
export function existingEntryIndex(error: unknown): number | undefined {
  if (!(error instanceof LogSubmitError) || error.status !== 409) return undefined
  let answer: unknown
  try {
    answer = JSON.parse(error.body)
  } catch {
    return undefined
  }
  const parsed = EntryExists.safeParse(answer)
  return parsed.success ? Number(/(\d+)$/u.exec(parsed.data.message)![1]) : undefined
}

/** The size limit of a checkpoint note: a checkpoint with its signature lines is a few hundred bytes. */
const CHECKPOINT_SIZE_LIMIT = 64 * 1024

/** The size limit of a refusal body the submit step reads to name the log's reason. */
const REFUSAL_BODY_LIMIT = 4 * 1024

/** How many characters of a refusal's body its error quotes. */
export const REFUSAL_EXCERPT_CHARACTERS = 500

/** How many bytes of a refusal's body are read for the excerpt; the rest is not read. */
const REFUSAL_READ_LIMIT = 4 * 1024

/**
 * The only answers that mean the log refuses an entry's key type: HTTP 400 with a JSON body whose `message` is one of
 * these. Rekor v2 gives the first whenever it cannot build a `hashedrekord` entry from a request, which includes a key
 * type its instance does not allow; Rekor v1 gives the second for a disallowed algorithm. Because Rekor v2's message
 * also covers a malformed request, a signer moves to its next key only after its own request verified locally.
 */
export const ENTRY_TYPE_REFUSALS: readonly string[] = ['invalid hashedrekord request', 'entry algorithms are not allowed']

/** The log answered an entry submission with a status other than success. */
export class LogSubmitError extends Error {
  /** The HTTP status. */
  readonly status: number
  /** The answer's body as text, at most {@link REFUSAL_BODY_LIMIT} bytes. */
  readonly body: string

  /**
   * @param url - the submission URL.
   * @param status - the HTTP status.
   * @param body - the answer's body as text.
   */
  constructor(url: string, status: number, body: string) {
    // The message carries the same stripped excerpt as any other refusal, so the log's own text cannot steer a terminal.
    const excerpt = refusalExcerpt(body)
    super(`${url} answered HTTP ${String(status)}${excerpt === '' ? '' : `: ${excerpt}`}`)
    this.name = 'LogSubmitError'
    this.status = status
    this.body = body
  }
}

/**
 * Read a body's chunks until it ends or {@link REFUSAL_READ_LIMIT} bytes are read.
 * @param reader - the body's reader.
 * @param chunks - receives each chunk as it is read, so a read that fails part-way leaves the earlier ones.
 */
async function readInto(reader: ReadableStreamDefaultReader<Uint8Array>, chunks: Uint8Array[]): Promise<void> {
  let read = 0
  while (read < REFUSAL_READ_LIMIT) {
    const { done, value } = await reader.read()
    if (done) return
    chunks.push(value)
    read += value.byteLength
  }
}

/**
 * Read a refused response's body, stopping at {@link REFUSAL_READ_LIMIT} bytes and cancelling the rest, so a body that
 * never ends cannot hold the request open.
 * @param response - the refused response.
 * @returns the body's text, at most {@link REFUSAL_READ_LIMIT} bytes; empty when it is empty or cannot be read.
 */
async function refusalBody(response: Response): Promise<string> {
  const reader = response.body?.getReader()
  if (reader === undefined) return ''
  const chunks: Uint8Array[] = []
  try {
    await readInto(reader, chunks)
  } catch {
    // The body's read failed part-way (a reset connection or the request's timeout); the refusal is the error reported, and the bytes read so far still make its excerpt.
  }
  await reader.cancel().catch(() => undefined)
  return new TextDecoder('utf-8', { fatal: false }).decode(Buffer.concat(chunks).subarray(0, REFUSAL_READ_LIMIT))
}

/**
 * The start of a refused request's body, for its error: the log names its reason there, such as Rekor's
 * `{"code":3,"message":"invalid hashedrekord request"}`.
 * @param body - the refused response's body, as {@link refusalBody} read it.
 * @returns at most {@link REFUSAL_EXCERPT_CHARACTERS} characters of the body, with each run of control, format and
 * line-separator characters shown as one space so the log's text cannot steer a terminal; empty when the body is empty.
 */
function refusalExcerpt(body: string): string {
  return [...body.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').trim()].slice(0, REFUSAL_EXCERPT_CHARACTERS).join('')
}

/**
 * Whether a submission failure is the log refusing the entry's key type, and nothing else.
 * @param error - the failure.
 * @returns `true` only for a {@link LogSubmitError} of status 400 whose body is a JSON object whose `message` is exactly
 *   one of {@link ENTRY_TYPE_REFUSALS}.
 */
export function isEntryTypeRefusal(error: unknown): boolean {
  if (!(error instanceof LogSubmitError) || error.status !== 400) return false
  let decoded: unknown
  try {
    decoded = JSON.parse(error.body)
  } catch (_notJson) {
    // A body that is not JSON is no type refusal.
    return false
  }
  if (typeof decoded !== 'object' || decoded === null || !('message' in decoded)) return false
  return typeof decoded.message === 'string' && ENTRY_TYPE_REFUSALS.includes(decoded.message)
}

/**
 * Submit an entry request.
 * @param url - the log's `/api/v2/log/entries`.
 * @param entry - the request.
 * @returns the answer.
 * @throws LogSubmitError when the log answers with a status other than 2xx; Error when it cannot be reached.
 */
async function submitEntry(url: string, entry: HashedRekordRequest): Promise<Response> {
  const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(entry), signal: AbortSignal.timeout(RELEASE_LOG_REQUEST_TIMEOUT_SECONDS * 1000) })
  if (response.ok) return response
  // The body is read through the same capped, cancelling read as any other refusal, so a body that never ends cannot
  // hold the submission open; the type refusal is decided on the JSON it carries.
  throw new LogSubmitError(url, response.status, await refusalBody(response))
}

/**
 * The error for a refused request.
 * @param url - the request's URL.
 * @param response - the refused response.
 * @returns an error naming the URL, the status and the start of the body.
 */
async function refusal(url: string, response: Response): Promise<Error> {
  const excerpt = refusalExcerpt(await refusalBody(response))
  return new Error(`${url} answered HTTP ${String(response.status)}${excerpt === '' ? '' : `: ${excerpt}`}`)
}

async function respond(url: string, init?: RequestInit): Promise<Response> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(RELEASE_LOG_REQUEST_TIMEOUT_SECONDS * 1000) })
  if (!response.ok) throw await refusal(url, response)
  return response
}

async function bytesOf(url: string, response: Response, limit: number): Promise<Buffer> {
  const bytes = Buffer.from(await response.arrayBuffer())
  if (bytes.byteLength > limit) throw new Error(`${url} answered ${String(bytes.byteLength)} bytes, above ${String(limit)}`)
  return bytes
}

/**
 * Read a tile below a log's tile prefix.
 * @param prefix - the tile prefix.
 * @param path - the tile's path.
 * @returns the tile's bytes, or `undefined` when the log answers 404.
 * @throws Error on any other failed answer or one larger than a full tile.
 */
async function fetchTile(prefix: string, path: string): Promise<Uint8Array | undefined> {
  const url = `${prefix.replace(/\/+$/u, '')}/${path}`
  const response = await fetch(url, { signal: AbortSignal.timeout(RELEASE_LOG_REQUEST_TIMEOUT_SECONDS * 1000) })
  if (response.status === 404) return undefined
  if (!response.ok) throw await refusal(url, response)
  return bytesOf(url, response, TILE_WIDTH * 32)
}

/**
 * Log a signed release file, the manifest or the packs file, and assemble its verified bundle.
 * @param endpoints - the log's and the distributor's URLs.
 * @param root - the trusted root, whose log and witness keys the bundle must verify with.
 * @param manifestName - the manifest file's name.
 * @param manifest - the manifest file's bytes.
 * @param version - the release version.
 * @param entry - the request the signing command wrote.
 * @param attempts - how many times to ask for a witnessed checkpoint that covers the entry.
 * @param wait - waits between attempts.
 * @param document - which signed release file is logged: the manifest, or the packs file, whose bundle names it.
 * @param options - `accepted`, an entry the log accepted in an earlier run, proved instead of submitting `entry`; and
 *   `submitted`, told what the log answered before any checkpoint is asked for. A log that answers HTTP 409, that it
 *   holds an equivalent entry at an index ({@link existingEntryIndex}), is taken at its word only as far as the proof
 *   goes: the bundle names `entry`'s own body ({@link entryBody}) at that index, so it verifies only when the index's
 *   leaf in a witness-cosigned checkpoint is exactly that body; any other 409 is a refusal.
 * @returns the bundle, verified offline.
 * @throws Error when a kept entry's body does not name these bytes under the root, the log refuses the entry, the
 *   entry at the index a 409 names is not this request's, a checkpoint does not parse, a tile the proof needs is not served or
 * has the wrong length, no checkpoint a listed witness cosigned covers the entry in time, or the bundle fails any
 * other step.
 */
export async function logRelease(endpoints: LogEndpoints, root: RootMetadata, manifestName: string, manifest: Uint8Array, version: string, entry: HashedRekordRequest, attempts: number, wait: () => Promise<void>, document: 'manifest' | 'packs' = 'manifest', options: { readonly accepted?: LogSubmission, readonly submitted?: (submission: LogSubmission) => Promise<void> } = {}): Promise<ReleaseLogBundle> {
  let logged: { readonly logIndex: number, readonly integratedTime: number, readonly body: string }
  let existing: number | undefined
  if (options.accepted === undefined) {
    let response: Response | undefined
    try {
      response = await submitEntry(endpoints.submit, entry)
    } catch (error) {
      existing = existingEntryIndex(error)
      if (existing === undefined) throw error
    }
    if (response === undefined) {
      // The log names an index and no body: the proof below holds this request's own body to that index's leaf.
      logged = { logIndex: existing!, integratedTime: 0, body: entryBody(entry).toString('base64') }
    } else {
      const submitted = Submitted.parse(await response.json())
      // Protobuf JSON omits an int64 that is zero, so an absent index or time is 0.
      logged = { logIndex: submitted.logIndex ?? 0, integratedTime: submitted.integratedTime ?? 0, body: submitted.canonicalizedBody }
    }
    await options.submitted?.({ entry, ...logged })
  } else {
    // A kept answer proves only an entry of this very file: its body must name these bytes, signed by a key the root lists.
    try {
      verifyEntryBody(root, manifest, version, Buffer.from(options.accepted.body, 'base64'))
    } catch (error) {
      throw new Error(`the kept log entry ${String(options.accepted.logIndex)} is not an entry of this ${manifestName}: ${(error as Error).message}`, { cause: error })
    }
    logged = { logIndex: options.accepted.logIndex, integratedTime: options.accepted.integratedTime, body: options.accepted.body }
  }
  for (let attempt = 0; attempt < attempts; attempt++) {
    const checkpoint = (await bytesOf(endpoints.checkpoint, await respond(endpoints.checkpoint), CHECKPOINT_SIZE_LIMIT)).toString('utf8')
    const { size, rootHash } = parseCheckpoint(splitNote(checkpoint).body)
    if (size > logged.logIndex) {
      const hashes = await inclusionProofFromTiles(logged.logIndex, size, path => fetchTile(endpoints.tiles, path))
      const bundle: ReleaseLogBundle = {
        schema: RELEASE_LOG_BUNDLE_SCHEMA,
        manifest: { name: manifestName, sha256: brandString<ReleaseLogBundle['manifest']['sha256']>(createHash('sha256').update(manifest).digest('hex')) },
        entry: logged,
        inclusion: { logIndex: logged.logIndex, treeSize: size, rootHash: rootHash.toString('hex'), hashes: hashes.map(hash => hash.toString('hex')) },
        checkpoint,
      }
      try {
        verifyBundle(root, manifest, version, bundle, document)
        return bundle
      } catch (error) {
        if (error instanceof LogVerificationError && error.failure === 'witness-cosignature-missing') {
          // A later checkpoint may carry the cosignature.
        } else if (existing !== undefined) {
          throw new Error(`the log answered that it holds an entry equal to this ${manifestName}'s request at index ${String(existing)}, and that entry does not prove to be this request's: ${(error as Error).message}`, { cause: error })
        } else {
          throw error
        }
      }
    }
    await wait()
  }
  throw new Error(`no checkpoint cosigned by a listed witness covered log index ${String(logged.logIndex)} after ${String(attempts)} attempts; the release is not published`)
}

/** A release file logged by {@link logFirstAccepted} or {@link logWithFallback}. */
export interface LoggedFile {
  /** The verified bundle. */
  readonly bundle: ReleaseLogBundle
  /** The request the log accepted. */
  readonly entry: HashedRekordRequest
  /** The position in the requests, or the signers, of the one the log accepted. */
  readonly signer: number
}

/**
 * Log a signed release file with the first of its signed entry requests whose key type the log accepts.
 *
 * Each request is verified first as a client would verify its entry under the root ({@link verifyEntryBody}), so a
 * request that is wrong never reaches the log. The next request is tried only when the log refuses the entry with one
 * of {@link ENTRY_TYPE_REFUSALS} ({@link isEntryTypeRefusal}); any other status, an unreachable log, a timeout, a
 * checkpoint that never covers the entry and a bundle that does not verify end the attempt. The log accepting an entry
 * proves nothing by itself: {@link logRelease} returns only a bundle that verified under the root.
 * @param endpoints - the log's and the distributor's URLs.
 * @param root - the trusted root the release verifies under.
 * @param name - the signed file's name.
 * @param bytes - the signed file's bytes.
 * @param version - the release version, read from the signed file.
 * @param entries - the signed entry requests, in the order to try them.
 * @param attempts - how many times to ask for a witnessed checkpoint that covers the entry.
 * @param wait - waits between attempts.
 * @param document - which signed release file is logged.
 * @param warn - reports each refused key type.
 * @param keep - an entry an earlier run kept, proved instead of submitting any request; or a request an earlier run
 *   submitted, submitted again in its position's place; and what to tell before each submission and once the log
 *   accepts one ({@link LogKeep}).
 * @returns the bundle, the accepted request and its position.
 * @throws Error when no request is given, a request does not verify locally, the last request's type is refused, or
 *   any other failure of {@link logRelease}.
 */
export async function logFirstAccepted(endpoints: LogEndpoints, root: RootMetadata, name: string, bytes: Uint8Array, version: string, entries: readonly HashedRekordRequest[], attempts: number, wait: () => Promise<void>, document: 'manifest' | 'packs', warn: (line: string) => void, keep: LogKeep = {}): Promise<LoggedFile> {
  if (keep.resume !== undefined) {
    const { submission, signer } = keep.resume
    return { bundle: await logRelease(endpoints, root, name, bytes, version, submission.entry, attempts, wait, document, { accepted: submission }), entry: submission.entry, signer }
  }
  if (entries.length === 0) throw new Error(`no key this machine holds may sign the log entry of ${name} under root ${String(root.version)}`)
  const typeOf = (entry: HashedRekordRequest): string => entry.hashedRekordRequestV002.signature.verifier.keyDetails
  // A request an earlier run submitted takes its position's place; the positions before it were refused that run.
  const resubmit = keep.resubmit
  if (resubmit !== undefined && resubmit.signer >= entries.length) throw new Error(`the kept log request of ${name} names request ${String(resubmit.signer)}, and there are ${String(entries.length)}`)
  const tried = resubmit === undefined ? [...entries.entries()] : [[resubmit.signer, resubmit.entry] as const, ...[...entries.entries()].slice(resubmit.signer + 1)]
  for (const [position, entry] of tried) {
    try {
      verifyEntryBody(root, bytes, version, entryBody(entry))
    } catch (error) {
      // A kept request is checked as a new one is, before it is sent: a request for other bytes is never resubmitted.
      const kept = resubmit !== undefined && entry === resubmit.entry ? 'kept ' : ''
      throw new Error(`the ${kept}${typeOf(entry)} log entry of ${name} does not verify under root ${String(root.version)}, so it was not submitted: ${(error as Error).message}`, { cause: error })
    }
    await keep.submitting?.(entry, position)
    try {
      const submitted = keep.submitted === undefined ? undefined : (submission: LogSubmission): Promise<void> => keep.submitted!(submission, position)
      return { bundle: await logRelease(endpoints, root, name, bytes, version, entry, attempts, wait, document, submitted === undefined ? {} : { submitted }), entry, signer: position }
    } catch (error) {
      if (!isEntryTypeRefusal(error) || position === entries.length - 1) throw error
      warn(`the log refused the ${typeOf(entry)} entry of ${name} (${(error as Error).message}); trying ${typeOf(entries[position + 1]!)}`)
    }
  }
  // The loop returns or throws at its last request.
  throw new Error(`no entry request logged ${name}`)
}

/**
 * Sign a release file's entry request with each signer, in order, and log it as {@link logFirstAccepted} does.
 * @param endpoints - the log's and the distributor's URLs.
 * @param root - the trusted root the release verifies under.
 * @param name - the signed file's name.
 * @param bytes - the signed file's bytes.
 * @param version - the release version.
 * @param signers - the keys that may sign the entry, in the order to try them ({@link entrySigners}).
 * @param attempts - how many times to ask for a witnessed checkpoint that covers the entry.
 * @param wait - waits between attempts.
 * @param document - which signed release file is logged.
 * @param warn - reports each refused key type.
 * @param keep - as {@link logFirstAccepted} takes it.
 * @returns the bundle, the accepted request and its signer's position.
 * @throws Error as {@link logFirstAccepted} throws.
 */
export async function logWithFallback(endpoints: LogEndpoints, root: RootMetadata, name: string, bytes: Uint8Array, version: string, signers: readonly LogEntrySigner[], attempts: number, wait: () => Promise<void>, document: 'manifest' | 'packs', warn: (line: string) => void, keep: LogKeep = {}): Promise<LoggedFile> {
  // A resumed entry signs no new request.
  const entries = keep.resume === undefined ? signers.map(signer => entryRequest(bytes, signer.key, signer.keyDetails)) : []
  return logFirstAccepted(endpoints, root, name, bytes, version, entries, attempts, wait, document, warn, keep)
}
