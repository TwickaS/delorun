/**
 * Folder moves of an import: a home copied from another computer names its project folders by the paths they had
 * there, such as `/home/ubuntu/work`, while they now lie elsewhere, such as `/home/ana/work`. `delorun import-home
 * --folder <old>=<new>` names each move; the import then files the workspaces and chats under the new paths. A chat's
 * folder is part of its log, in the header that upstream's JSONL backend writes first, and the backend keeps each chat
 * under a project directory named after that folder ({@link projectKey}), so a moved chat lands with its header
 * rewritten and under the new folder's project directory. Every other byte of its log is carried as it was.
 *
 * A move changes where a workspace and its chats land, never what the import checks: the sensitive-folder rule and the
 * rule that a chat works inside its workspace apply to the paths as they land.
 *
 * @module @delorun/archive/dsh-import/folders
 */
import { isAbsolute, resolve, sep } from 'node:path'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { DshImportError } from './errors.ts'

/** One folder move: every path at or below {@link from} lands at or below {@link to}. */
export interface FolderMove {
  /** The folder as the copied home names it, absolute and normalised. */
  readonly from: string
  /** Where it lies now, absolute and normalised. */
  readonly to: string
}

/**
 * Read one `--folder` value, `<old>=<new>`: two absolute paths, split at the first `=`.
 * @param text - the value.
 * @returns the move, both paths normalised.
 * @throws DshImportError `DSH_IMPORT_FOLDER_MOVE` when it is not two absolute paths, either is the file-system root, or both are one folder.
 */
export function parseFolderMove(text: string): FolderMove {
  const split = text.indexOf('=')
  const from = split < 0 ? '' : text.slice(0, split)
  const to = split < 0 ? '' : text.slice(split + 1)
  if (!isAbsolute(from) || !isAbsolute(to)) throw folderMoveError(`a folder move is <old folder>=<new folder>, both absolute paths, not ${JSON.stringify(text)}`)
  const move = { from: resolve(from), to: resolve(to) }
  if (move.from === resolve('/') || move.to === resolve('/')) throw folderMoveError(`a folder move never moves the root of the file system: ${JSON.stringify(text)}`)
  if (move.from === move.to) throw folderMoveError(`the folder move ${JSON.stringify(text)} names one folder twice`)
  return move
}

/**
 * Check a set of moves: no old folder may lie inside another, so each path has one move at most.
 * @param moves - the moves.
 * @returns the moves.
 * @throws DshImportError `DSH_IMPORT_FOLDER_MOVE` when two old folders are one or one lies inside the other.
 */
export function checkFolderMoves(moves: readonly FolderMove[]): readonly FolderMove[] {
  for (const [index, move] of moves.entries()) {
    const other = moves.slice(index + 1).find(candidate => within(candidate.from, move.from) || within(move.from, candidate.from))
    if (other !== undefined) throw folderMoveError(`the folder moves of ${JSON.stringify(move.from)} and ${JSON.stringify(other.from)} overlap; name each old folder once`)
  }
  return moves
}

/**
 * Where a path lands under the moves.
 * @param path - an absolute path from the copied home.
 * @param moves - the moves.
 * @returns the moved path, or the path itself when no move covers it.
 */
export function movedFolder(path: string, moves: readonly FolderMove[]): string {
  const move = moves.find(candidate => within(candidate.from, path))
  return move === undefined ? path : move.to + path.slice(move.from.length)
}

/**
 * Whether a path is a folder or lies inside it, comparing whole path segments.
 * @param folder - the folder.
 * @param path - the path.
 * @returns true for the folder itself and anything below it.
 */
function within(folder: string, path: string): boolean {
  return path === folder || path.startsWith(folder.endsWith(sep) ? folder : `${folder}${sep}`)
}

/**
 * The project directory upstream's JSONL backend keeps a chat under, for its working folder: a copy of
 * `projectKey` in `@deepseek-ai/dsh-session-persistence-jsonl`'s format module, whose package entry does not export it.
 * A spec holds the copy to upstream's own function.
 * @param cwd - the working folder.
 * @returns the project directory's name.
 * @throws {Error} for an empty folder.
 */
export function projectKey(cwd: string): string {
  if (cwd.length === 0) throw new Error('cannot encode an empty project path')
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < cwd.length; i++) {
    const code = cwd.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/u.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
      separatorRun = false
    }
  }
  const slug = readable.replace(/^-+/u, '') || 'root'
  return `--${slug.slice(0, 251)}--`
}

/** What a rewritten generation must hold before its header changes. */
export interface GenerationMove {
  /** The Session identifier the header must name. */
  readonly id: string
  /** The working folder the header must name. */
  readonly from: string
  /** The working folder it names afterwards. */
  readonly to: string
  /** The most plaintext the generation may decompress to. */
  readonly maxBytes: number
}

/**
 * Rewrite one chat generation's working folder. The generation is a run of Zstandard frames whose plaintext is one JSON
 * record per line, the Session header first. The rewritten generation holds the same lines, each in a frame of its
 * own, with the header's `cwd` replaced; upstream's reader decodes any run of whole-line frames.
 * @param bytes - the generation as the plan read it.
 * @param move - the chat, the folder its header must name, the new folder and the plaintext bound.
 * @returns the rewritten generation.
 * @throws DshImportError `DSH_IMPORT_SOURCE_CHANGED` when it does not decompress within the bound or its header does not name that chat and folder.
 */
export function moveGeneration(bytes: Buffer, move: GenerationMove): Buffer {
  let plain: string
  try {
    plain = zstdDecompressSync(bytes, { maxOutputLength: move.maxBytes }).toString('utf8')
  } catch (error: unknown) {
    throw generationError(move.id, `it does not decompress within ${String(move.maxBytes)} bytes (${(error as Error).message})`)
  }
  const lines = plain.split('\n')
  const header = headerOf(lines[0] ?? '')
  if (header?.['type'] !== 'session' || header['id'] !== move.id || header['cwd'] !== move.from) throw generationError(move.id, 'its header does not name the chat and the folder the preview showed')
  lines[0] = JSON.stringify({ ...header, cwd: move.to })
  // The plaintext ends with a newline, so the last piece is empty; a piece after the last newline is kept as it was.
  const pieces = lines.slice(0, -1).map(line => `${line}\n`)
  const tail = lines.at(-1) as string
  if (tail !== '') pieces.push(tail)
  return Buffer.concat(pieces.map(piece => zstdCompressSync(Buffer.from(piece, 'utf8'))))
}

/**
 * Parse a header line.
 * @param line - the first line.
 * @returns its fields, or undefined when it is not a JSON object.
 */
function headerOf(line: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(line)
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
  } catch {
    // A first line that is not JSON is not a header; the caller refuses it.
    return undefined
  }
}

/**
 * The refusal of a folder move.
 * @param message - what was wrong.
 * @returns the refusal.
 */
function folderMoveError(message: string): DshImportError {
  return new DshImportError('DSH_IMPORT_FOLDER_MOVE', message)
}

/**
 * The refusal of a generation that cannot be moved.
 * @param id - the chat.
 * @param why - why.
 * @returns the refusal.
 */
function generationError(id: string, why: string): DshImportError {
  return new DshImportError('DSH_IMPORT_SOURCE_CHANGED', `the chat ${JSON.stringify(id)} cannot move to its new folder: ${why}. Stop the program that uses the home you copy from and run the import again.`)
}
