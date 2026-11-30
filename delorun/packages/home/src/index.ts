/**
 * Contract C1's home, the one implementation every Delorun component uses:
 * resolving the Delorun home, creating its tree at the contract's modes, reading
 * and writing protected files, the per-profile home lock with the lock file and
 * holder identity Delorun's other locks share, the per-start token
 * and the listener of the two channels that check it; and the one report format of Delorun's command-line programs,
 * the refusal, with the last-resort report of a failure no command caught.
 *
 * @module @delorun/home
 */
export { HomeLayoutError } from './errors.ts'
export { codedReason, describeFailure, homeLayoutDescriber, profileOption, refusalDescriber, renderRefusal, type ErrorClass, type Refusal, type RefusalContext, type RefusalDescriber, type TextRedactor } from './refusal.ts'
export { claimFatalHandler, FATAL_EXIT, installLastResort, recordFatal, renderFatal, UNRECORDED_POINTER, type FatalEvent, type FatalProcess, type FatalRecord, type FatalReportOptions, type LastResortOptions } from './last-resort.ts'
export { FAIL_CLOSED_STUB, FAIL_CLOSED_STUB_KEY, isFailClosedStub, type FailClosedStub } from './fail-closed.ts'
export { resolveDelorunHome, type DelorunHome } from './resolve.ts'
export { shellQuote } from './shell-quote.ts'
export { checkPrivateDirectory, checkPrivateDirectorySync, ensureHomeTree, insideBwrapSandbox, runDirectory, SANDBOX_VIEW_ENV, type PrivateDirectoryOptions } from './tree.ts'
export { checkProtectedFile, checkProtectedFileSync, readProtectedFile, writeProtectedFile } from './protected-file.ts'
export { checkHolder, currentHolder, darwinProcessStart, holderAlive, holderIdentity, holderOf, linuxProcessStart, parseHolder, processExists, readPidNamespace, readProcessStart, SYSTEM_PROCESS_TABLE, type HolderCheck, type HolderIdentity, type ProcessHolder, type ProcessTable, type UnconfirmedHolder } from './holder.ts'
export { isLockId, LockFile, randomLockId, type LockFileKind } from './lock-file.ts'
export { checkHomeProcess, isRuntimeVersionText, runsDelorunRelease, runsReleaseExecutable, type HomeProcessExpectation } from './home-process-check.ts'
export { darwinProcessProgram, linuxProcessProgram, parsePsProgram, readProcessProgram, type ProcessProgram } from './program.ts'
export { acquireHomeLock, adoptHomeLock, newStartId, readHomeLock, removeStaleLock, type AcquireOptions, type HolderAnswer, type HolderProbe, type HomeLock } from './lock.ts'
export { workspaceLocationHomes, workspaceLocationMessage, workspaceLocationProblem, type WorkspaceLocationHomes, type WorkspaceLocationProblem } from './workspace-location.ts'
export { newStartToken, parseStartToken, readStartTokenFile, removeStartTokenFile, StartTokenCheck, startTokenFile, writeNewStartToken } from './start-token.ts'
export { authenticateLine, listenTokenSocket, type ChannelLimits, type ChannelLogDetails, type ChannelLogger, type ChannelRefusal, type ListenerRefusal, type TokenSocket, type TokenSocketOptions } from './token-socket.ts'
export { LOOPBACK_STUDIO_ADDRESS, REQUEST_LISTENER, isForeignFetchSite, isLoopbackHost, isSameLoopbackOrigin, listenerOf, loopbackAddressOf, stampListener, type LoopbackPort, type StampedRequest } from './arrival.ts'
