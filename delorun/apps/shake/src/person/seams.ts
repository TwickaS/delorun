/**
 * The seams where Delorun waits on the person's decision, found by rule in the source tree, and the channel through
 * which the shake test's `person` sees each one. A seam the rules find that {@link SEAMS} does not list fails the seam
 * spec, so a new way to ask the person cannot reach `main` without the counter reading it.
 *
 * @module @delorun/shake/person/seams
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

/**
 * How `person` sees an ask:
 * - `events`: a waterfall on the studio's `$events` stream (`approval/request`, `user-questions/request`), answered
 *   with `$events/result`; an approval is also written to the chat's session log as `approval/asked`.
 * - `card`: a card the studio polls (device pairing, an MCP server's consent), answered through its route.
 * - `confirmation`: a decision the person makes by calling a studio route with a confirmation field (`confirmed`,
 *   `confirmedRisk`, `acknowledged`); the scenario makes it through `person.confirm`.
 * - `terminal`: a question a CLI command asks on its terminal, answered by `person.terminal`.
 */
export type Channel = 'events' | 'card' | 'confirmation' | 'terminal'

/** One rule that finds seams: the files it reads and the text that marks a seam. */
export interface SeamRule {
  readonly id: string
  /** Folders, from the repository root, whose source files it reads. */
  readonly roots: readonly string[]
  /** Which of those files it reads, by path from the repository root. */
  readonly files: RegExp
  /** The text that marks a seam in a file. */
  readonly marks: RegExp
}

/** A source file, not a spec, a test helper, a declaration or a build output. */
const SOURCE = /\/src\/(?:.*\/)?[^/]+\.(?:ts|tsx|mts)$/u
const NOT_SOURCE = /(?:\/tests?\/|\/__tests__\/|\.spec\.|\.test\.|\.d\.ts$|\/lib\/|\/dist\/|\/node_modules\/)/u

/** The rules of issue #309, step 5. */
export const SEAM_RULES: readonly SeamRule[] = [
  { id: 'approval-service', roots: ['packages', 'delorun/packages', 'delorun/apps'], files: SOURCE, marks: /\b\w*[aA]pprov\w*\??\.request\(|\.request\(\{[\s\S]{0,600}?\btoolName\b|\bapproveEscalation\(|\bserviceAsk\(/u },
  { id: 'user-questions', roots: ['packages', 'delorun/packages', 'delorun/apps'], files: SOURCE, marks: /\buserQuestions\??\.(?:ask|askTimed)\(|\bget\(['"]userQuestions['"]\)/u },
  { id: 'consent-plugins', roots: ['delorun/packages'], files: /^delorun\/packages\/plugin-[a-z-]+-consent\/src\/(?:.*\/)?[^/]+\.ts$/u, marks: /\bapproval\??\.request\(|\bconfirmed\??:|\breviewId\b/u },
  { id: 'device-approval', roots: ['delorun/packages'], files: SOURCE, marks: /\brequestApproval\(|\bELEVATION_PATHS\b/u },
  { id: 'studio-confirmations', roots: ['delorun/packages'], files: /^delorun\/packages\/[^/]+\/src\/wire\.ts$/u, marks: /\b(?:confirmed|confirmedRisk|acknowledged)\b/u },
  // A terminal question: the CLI's helpers, any other helper named like them, clack, and readline's question.
  { id: 'cli-terminal', roots: ['delorun/apps/cli/src', 'delorun/apps/npm-launcher/src'], files: SOURCE, marks: /\b(?:ask|confirm)(?:On|In)Terminal\b|\bconfirmed\(|\bUNVERIFIED_CONFIRMATION\b|from '@clack\/prompts'|from 'node:readline(?:\/promises)?'|\.question\(|\[y\/N\]/u },
]

/** A seam the counter does not count, with the reason; the issue names the only ones: the person's own messages and the onboarding form. */
export interface NotCounted {
  readonly notCounted: string
}

/**
 * Every seam file the rules find, by path from the repository root, with the channel it is seen through. Files that
 * only declare a helper, or a wire that only names a confirmation field, are listed too: the rule cannot tell them from
 * a caller, and listing them costs a line where missing one would cost a prompt.
 */
export const SEAMS: Readonly<Record<string, Channel | NotCounted>> = {
  // The approval service and every caller of its request: tools, escalations, consent cards, a seat's relayed approval.
  'packages/interaction/user-approval/src/index.ts': 'events',
  'packages/core/tools/src/pipeline.ts': 'events',
  'packages/sandbox/sandbox/src/escalation.ts': 'events',
  'packages/shell/tool-bash/src/index.ts': 'events',
  'packages/shell/tool-pwsh/src/index.ts': 'events',
  'packages/fs/tool-fs/src/consent.ts': 'events',
  'packages/fs/tool-fs/src/sandbox.ts': 'events',
  'packages/core/tool-executor-ptc/src/ptc.ts': 'events',
  'packages/boot/plugin-manager/src/tools.ts': 'events',
  'delorun/packages/browser-use-browse/src/tool.ts': 'events',
  'delorun/packages/bundle-local/src/settings-tool.ts': 'events',
  'delorun/packages/bundle-local/src/workspace-rename.ts': 'events',
  'delorun/packages/plugin-agent-seats/src/relay/relay.ts': 'events',
  'delorun/packages/plugin-delegation-consent/src/service.ts': 'events',
  'delorun/packages/plugin-instruction-consent/src/plugin-folders.ts': 'events',
  'delorun/packages/plugin-main-chat/src/account-tools.ts': 'events',
  'delorun/packages/plugin-permission-defaults/src/abstract-socket-consent.ts': 'events',
  'delorun/packages/plugin-permission-defaults/src/index.ts': 'events',
  // A question from the model.
  'packages/interaction/tool-ask-user/src/index.ts': 'events',
  'packages/interaction/tool-ask-user/src/timed.ts': 'events',
  // The plan review, and the experimental callers that take the service by name.
  'packages/plan/plan-mode/src/index.ts': 'events',
  'packages/experimental/cua/src/application-access.ts': 'events',
  'packages/experimental/cua/src/mouse-control.ts': 'events',
  'packages/experimental/claude-code-mods/src/host-ops.ts': 'events',
  // Only checks that the service is there; its asks are in host-ops.ts.
  'packages/experimental/claude-code-mods/src/index.ts': 'events',
  // Cards the studio polls: a device's pairing request, a device's request to unlock, and an MCP server's start.
  'delorun/packages/home-auth/src/home-auth.ts': 'card',
  'delorun/packages/home-auth/src/reach-routes.ts': 'card',
  'delorun/packages/home-auth/src/elevation-routes.ts': 'card',
  'delorun/packages/home-auth/src/index.ts': 'card',
  'delorun/packages/home-auth/src/service.ts': 'card',
  'delorun/packages/plugin-mcp-consent/src/index.ts': 'card',
  'delorun/packages/plugin-mcp-consent/src/review.ts': 'card',
  'delorun/packages/plugin-mcp-consent/src/routes.ts': 'card',
  'delorun/packages/plugin-mcp-consent/src/wire.ts': 'card',
  // Studio routes the person calls with a confirmation: changes, updates, full access and network, standing delegation.
  'delorun/packages/plugin-changes/src/wire.ts': 'confirmation',
  'delorun/packages/plugin-update/src/wire.ts': 'confirmation',
  'delorun/packages/plugin-permission-defaults/src/wire.ts': 'confirmation',
  'delorun/packages/plugin-delegation-consent/src/routes.ts': 'confirmation',
  'delorun/packages/plugin-delegation-consent/src/wire.ts': 'confirmation',
  // Questions a CLI command asks on its terminal.
  'delorun/apps/cli/src/changes/command.ts': 'terminal',
  'delorun/apps/cli/src/changes/harness-command.ts': 'terminal',
  'delorun/apps/cli/src/changes/work-command.ts': 'terminal',
  'delorun/apps/cli/src/changes/setup-transfer.ts': 'terminal',
  'delorun/apps/cli/src/export/index.ts': 'terminal',
  'delorun/apps/cli/src/import-home/index.ts': 'terminal',
  'delorun/apps/cli/src/import-home/preview.ts': 'terminal',
  'delorun/apps/cli/src/logs/command.ts': 'terminal',
  'delorun/apps/cli/src/mcp/command.ts': 'terminal',
  'delorun/apps/cli/src/trash/index.ts': 'terminal',
  // The launcher's own questions, before Delorun runs: a release it cannot confirm, keys, an older release.
  'delorun/apps/npm-launcher/src/bin.ts': 'terminal',
  'delorun/apps/npm-launcher/src/repair.ts': 'terminal',
  'delorun/apps/cli/src/devices/command.ts': 'terminal',
  'delorun/apps/cli/src/export/command.ts': 'terminal',
  'delorun/apps/cli/src/import-home/command.ts': 'terminal',
  'delorun/apps/cli/src/import/command.ts': 'terminal',
  'delorun/apps/cli/src/import/index.ts': 'terminal',
  'delorun/apps/cli/src/inspector.ts': 'terminal',
  'delorun/apps/cli/src/plugin-builds.ts': 'terminal',
  'delorun/apps/cli/src/reach/command.ts': 'terminal',
  'delorun/apps/cli/src/recover-workspaces.ts': 'terminal',
  'delorun/apps/cli/src/trash/command.ts': 'terminal',
  'delorun/apps/cli/src/trash/terminal.ts': 'terminal',
  'delorun/apps/cli/src/update/command.ts': 'terminal',
  'delorun/apps/cli/src/workspace/command.ts': 'terminal',
  'delorun/apps/cli/src/setup/prompts.ts': { notCounted: 'the onboarding form' },
}

/**
 * The seams the rules find that {@link SEAMS} does not list, and the listed files the rules no longer find.
 * @param found - what {@link findSeams} found.
 * @param seams - the table; {@link SEAMS} by default.
 * @returns both lists, sorted.
 */
export function unreadSeams(found: readonly FoundSeam[], seams: Readonly<Record<string, Channel | NotCounted>> = SEAMS): { readonly unread: string[]; readonly stale: string[] } {
  const files = new Set(found.map(seam => seam.file))
  return {
    unread: found.filter(seam => !Object.hasOwn(seams, seam.file)).map(seam => `${seam.file} (${seam.rules.join(', ')})`),
    stale: Object.keys(seams).filter(file => !files.has(file)).sort(),
  }
}

/**
 * Every source file under a folder.
 * @param root - the repository root.
 * @param folder - the folder, from the root.
 * @returns the files' paths from the root.
 */
function filesUnder(root: string, folder: string): string[] {
  const found: string[] = []
  const walk = (directory: string): void => {
    let names: string[]
    try {
      names = readdirSync(join(root, directory))
    } catch {
      return
    }
    for (const name of names) {
      if (name === 'node_modules' || name === 'lib' || name === 'dist' || name.startsWith('.')) continue
      const path = `${directory}/${name}`
      if (statSync(join(root, path)).isDirectory()) walk(path)
      else found.push(path)
    }
  }
  walk(folder)
  return found
}

/** One file a rule found. */
export interface FoundSeam {
  readonly file: string
  readonly rules: readonly string[]
}

/**
 * Find the seam files of a source tree by {@link SEAM_RULES}.
 * @param root - the repository root.
 * @param rules - the rules; {@link SEAM_RULES} by default.
 * @returns each file a rule marks, with the rules that mark it, sorted by path.
 */
export function findSeams(root: string, rules: readonly SeamRule[] = SEAM_RULES): FoundSeam[] {
  const byFile = new Map<string, string[]>()
  for (const rule of rules) {
    for (const folder of rule.roots) {
      for (const file of filesUnder(root, folder)) {
        const path = relative(root, join(root, file)).split('\\').join('/')
        if (!rule.files.test(path) || NOT_SOURCE.test(path)) continue
        if (!rule.marks.test(readFileSync(join(root, path), 'utf8'))) continue
        byFile.set(path, [...new Set([...byFile.get(path) ?? [], rule.id])])
      }
    }
  }
  return [...byFile].map(([file, found]) => ({ file, rules: found })).sort((a, b) => a.file.localeCompare(b.file))
}
