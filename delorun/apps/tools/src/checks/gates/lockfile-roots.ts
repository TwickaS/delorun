/**
 * The repository's pnpm roots, in one list that both the licence gate (`gates:licence`) and the worktree setup
 * (`setup-worktree.ts`) read, so a root the gate judges is always one the setup installs. The setup runs with plain
 * `node` before any dependency is installed, so this module imports nothing.
 *
 * @module @delorun/tools/checks/gates/lockfile-roots
 */

/**
 * The repository's pnpm roots, each with its own lockfile, relative to the repository root: the root workspace, and
 * the installs `pnpm-workspace.yaml` keeps out of it.
 */
export const LOCKFILE_ROOTS = ['.', 'delorun/apps/docs', 'delorun/apps/website', 'delorun/apps/release-channel/deploy'] as const
