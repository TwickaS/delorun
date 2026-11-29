---
description: "The @delorun/supervisor package, for maintainers of the home process and the Docker runtimes: Delorun's Docker supervisor with its fixed-schema API on a socket under ~/.delorun, the start-token check, supervisor roots, image checks against the verified release manifest, the capability report built by inspection, hardened workspace containers and its operational log."
---

# @delorun/supervisor

English | [中文](README.zh.md)

## Summary

This package is the Docker supervisor of [contract C9](../../docs/contracts/c09-runtime-supervisor.md), the only Delorun component that calls Docker. It runs as a separate process of the person's user, which the home process launches when it is given a supervisor setup. No shipped command does that: `delorun start` passes no supervisor setup and no setup step writes the roots file, so the supervisor never runs and no Docker workspace exists for a person today. It serves a fixed-schema API on `run/<profile>/supervisor.sock` under the Delorun home and accepts a request only with the current home-process start's token ([C1](../../docs/contracts/c01-home-layout.md)). It builds the capability report by inspecting a probe container, resolves every workspace root against the supervisor's roots file, which no command writes, runs only images whose digests the verified release manifest lists, and logs to [C20](../../docs/contracts/c20-operational-logs.md)'s `supervisor-<profile>` surface through [`@delorun/logs`](../logs/README.md). The contract's values and types come from [`@delorun/contract-runtime-supervisor`](../contract-runtime-supervisor/README.md).

## Contents

- [Launching the supervisor](#launching-the-supervisor)
- [The socket and the token](#the-socket-and-the-token)
- [The API](#the-api)
- [Supervisor roots](#supervisor-roots)
- [Images and the verified manifest](#images-and-the-verified-manifest)
- [The capability report](#the-capability-report)
- [Workspace containers](#workspace-containers)
- [The operational log](#the-operational-log)
- [Not implemented](#not-implemented)
- [Tests](#tests)

## Launching the supervisor

The home process ([C19](../../docs/contracts/c19-home-process.md), [`@delorun/home-process`](../home-process/README.md)) owns the start token. At each start it writes the token to `run/<profile>/start-token` with `@delorun/home`'s `writeNewStartToken`, then spawns `src/main.ts` with a pipe on file descriptor 3 (`LAUNCH_FD`) and writes one launch line to it with `encodeLaunch`:

| Field | Value |
| --- | --- |
| `v` | 1 |
| `home`, `profile` | the resolved Delorun home and the CLI profile |
| `startId` | C1's start id of this start |
| `token` | this start's token |
| `manifest` | the `images` entries of the release manifest the home process verified for the running runtime |
| `imagePull` | `registry` to pull a listed image the engine lacks, by digest; `none` to use only images the engine holds |
| `seccompDirectory` | the absolute directory holding the seccomp profile files the manifest lists |
| `logLevel` | the most detailed level the supervisor logs |
| `timing` | `engineCallMs` (1 to 600 seconds) and `pullMs` (10 seconds to 1 hour), the deadlines of an Engine API call and of a pull; `firstByteMs` (0.1 to 5 seconds), the time from connect to a request's first byte; `refusalLogIntervalMs` (1 second to 1 hour), the shortest time between two records of refused authentications |

The token reaches the supervisor only through the pipe, never a command line or an environment variable. The pipe stays open while the start runs; when the home process closes it or dies, the supervisor closes its socket and exits, and the next start launches a new supervisor with the new token. The supervisor watches the pipe from before it reads the launch line, so a pipe that closes while the supervisor starts still stops it. Containers keep running across that restart. `Supervisor.start` runs the same supervisor in a process that already holds these values.

## The socket and the token

- The socket is `@delorun/home`'s token channel ([the token channels](../home/README.md#the-token-channels)) with C9's limits: the pathname socket `run/<profile>/supervisor.sock`, in a run directory that must pass C1's 0700 check. A path over 103 bytes is refused with `SOCKET_PATH_TOO_LONG`. The socket is bound under a temporary name in the run directory, set to mode 0600 and renamed into place, replacing a socket an earlier supervisor of the profile left; any other file at the path is refused. Stopping removes the path only while it is still this supervisor's socket, by device and inode, so an older supervisor that stops late leaves a newer one's socket in place. A start that fails after binding closes and removes its temporary socket, and each start removes temporary sockets an earlier supervisor left. The supervisor resolves the home once at its start and derives the run and helper directories, the labels' home id and the mount sources from the canonical path.
- Each connection carries one request line of at most 65,536 bytes; its first byte must arrive within `firstByteMs` and the whole line within 5 seconds (`REQUEST_TIMEOUT`), and a 33rd open connection is answered `BUSY`. A connection's slot is released once its response line is written, and a connection whose caller has not closed it `firstByteMs` later is closed.
- `@delorun/home`'s `StartTokenCheck` compares the request's `token` with the current start's token through fixed-length digests in constant time. A missing, wrong or previous start's token, and a line that is not a JSON object, receive `UNAUTHENTICATED` and nothing else. Refused authentications are logged at most once per `refusalLogIntervalMs`, with the count of those not logged.
- The token is checked before the schema is read, so a caller without the token learns nothing about the API.
- `@delorun/home`'s `readStartTokenFile` reads the token file through C1's protected-file check, for `delorun` client commands.

## The API

`decodeRequest` checks an authenticated request against the closed schema of C9's `SupervisorRequest`: an unknown `op`, an unknown field at any depth, or a value outside its type or bound is refused with `SCHEMA_VIOLATION`, whose detail names the field and never its value. No field names an image, a Docker flag, a mount, an environment variable, a command, a device, a capability or a network. Operations on one workspace run in arrival order. Each response line has `ok`; a failure has C9's `error` code and a `detail`. A failure the supervisor did not expect closes the connection without a response line and is logged.

| `op` | Served |
| --- | --- |
| `capabilities` | the Docker part of the report and the availability of each shape; `refresh: true` inspects again |
| `workspace.create`, `.start`, `.stop`, `.remove`, `.inspect`, `.list`, `.egress` | S2 workspace containers, their networks and their egress proxy |
| `helper.start`, `s3.create`, `s3.start`, `s3.stop`, `s3.inspect` | refused with `SHAPE_UNAVAILABLE`: the S2 helper and the S3 container exist only with their shapes |

## Supervisor roots

`loadRootRules` reads `supervisor/roots.json` at the supervisor's start through C1's protected-file check; a missing file means no parent, so every root is refused. A record that is not `{"v":1,"parents":[...]}` with at most 16 parents, or whose parent is not stored as an existing canonical path or is one setup refuses, stops the start. Nothing in this package writes the file.

`resolveWorkspaceRoot` resolves the requested root with `realpath` and compares it by file identity, the device and inode of the root and of each of its ancestors, so an alias such as a bind mount counts as the directory it shows. It refuses with `ROOT_REFUSED` the filesystem root, the OS home directory or a path containing it, the Delorun home or a path containing it or lying inside it, a path inside or containing the root of any other workspace container on the engine that carries Delorun's labels, whatever its home or profile, a path that does not resolve, and anything that is not a directory the person owns. A root not strictly inside a parent is refused with `ROOT_NOT_UNDER_PARENT`. `recheckMountedRoot` runs before every start: a recorded root must still resolve to itself and pass the same rules.

## Images and the verified manifest

The supervisor depends only on [C2](../../docs/contracts/c02-release-manifest.md)'s types: it takes the verified manifest as the `VerifiedManifest` input, whose `images` the home process sends at launch after the release verifier has checked the manifest. Verifying a signature, a timestamp or a log entry is not this package's job, and no request names an image.

- `listedImage` takes C9's repository at the engine platform's digest, and refuses with `IMAGE_NOT_IN_MANIFEST` an entry naming another repository or a platform without a digest.
- `ensureListedImage` looks the image up as `<repository>@<digest>`, pulls exactly that reference when it is absent and `imagePull` is `registry`, refuses a failed pull with `IMAGE_PULL_FAILED`, and refuses with `IMAGE_NOT_IN_MANIFEST` an absent image when pulling is off and an image whose recorded digests include none the manifest lists. Containers are created from that reference only, never a tag.
- `loadSeccompProfile` reads the image's `seccomp` file, when the manifest lists one, from `seccompDirectory` and refuses with `IMAGE_NOT_IN_MANIFEST` a name that is not one path segment, a missing file, or one whose length or SHA-256 differs. Every container of the image, the probe included, runs under that profile; without one, under the engine's default profile, never `unconfined`.

## The capability report

`inspectDocker` resolves the active Docker context as the `docker` command does (`DOCKER_HOST`, `DOCKER_CONTEXT`, the configuration's `currentContext`), reads the engine's `info` and `version`, and creates a probe container from the S2 image's listed digest with the Small preset on an internal network of its own. It reads the container's inspect record and runs fixed probe commands in it as execs whose exit code alone is read. A limit is `enforced` only when both show it:

| Limit | Inspected | Confirmed inside the container |
| --- | --- | --- |
| `cpu`, `memory`, `pids` | `NanoCpus`, `Memory` and `MemorySwap`, `PidsLimit` | the cgroup's quota and limits |
| `disk` | `StorageOpt.size`; an engine that refuses it gives `not-enforced` with its message | the root filesystem's size is within the limit |
| `cap-drop`, `no-new-privileges`, `seccomp` | `CapDrop`, `SecurityOpt`, the engine's seccomp option | empty `CapBnd`, `CapPrm`, `CapEff` and `CapAmb`, `NoNewPrivs` and `Seccomp` in `/proc/self/status` |
| `read-only-root`, `user-namespace` | `ReadonlyRootfs`, the engine's `userns` or `rootless` option | `/` mounted read-only; a `uid_map` that is not the identity |
| `network-isolation` | the probe network is internal and the container's only network | no default route on an interface other than `lo` |
| `host-gateway-block`, `host-loopback-block` | the probe network's `Options` ask for the bridge driver's `isolated` gateway mode, so it has no gateway address | connects to a listener the supervisor opens on the gateway address, and to a loopback listener through `host.docker.internal`, `10.0.2.2` and the gateway, all fail; a network with no gateway address at all, which the `isolated` mode leaves, is the block itself |
| `egress-allowlist` | | `unknown`: the probe needs the S2 image's egress proxy |

A probe tool that is missing or does not finish gives `unknown`, and so does a gateway address the supervisor cannot listen on, which is the case when the engine runs in a VM. The probe container and its network are removed before the report returns, whatever happened. `shapesOf` offers a shape only when C9's required limits are `enforced` and its image is listed, `host-gateway-block` among them; S2 is never offered on Docker Desktop, on any host system, because its helper sockets cannot cross Desktop's VM file sharing, and file watching is reported `supported` only on a Linux engine.

## Workspace containers

`workspace.create` requires S2 to be offered, refuses credential forwarding, resolves the root, checks the preset against the engine's machine (`PRESET_OUT_OF_RANGE`), makes the S2 image present and creates, under the home's and profile's labels:

- the internal network `delorun-ws-<12 hex>`, created from `networkBody` with the bridge driver's `isolated` gateway mode, so its bridge carries no host address and the container has no gateway on the machine to reach;
- the container of that name, built by `createBody`: every capability dropped, `no-new-privileges`, the listed seccomp profile or the engine's default, a read-only root with a tmpfs `/tmp` of the preset's size, the preset's CPU, memory and PID limits with swap equal to memory, the disk size where the report found it enforced, an init process, no restart policy, no device, none of the host's namespaces, the workspace user of C9's helper channel, and bind mounts of only the resolved root (at the same path, writable) and the helper's directory `run/<profile>/s2/<12 hex>/` at `/run/delorun-helper` read-only, with its `channel/` subdirectory writable at `/run/delorun-helper/channel`;
- unless egress is `none`, the egress proxy `delorun-ws-<12 hex>-proxy` from the same digest on `delorun-ws-<12 hex>-out` and the internal network, started with C9's entry `/usr/local/bin/delorun-egress-proxy` (`EGRESS_PROXY_ENTRY`), its mode and hosts in `DELORUN_EGRESS_MODE` and `DELORUN_EGRESS_HOSTS`, and the workspace's resource limits.

After creating each container the supervisor compares its inspect record with its body (`hardeningDifferences`); a mount that differs from the resolved paths removes everything created with `ROOT_REFUSED`, and a setting the engine did not apply with `LIMITS_MISSING`. The workspace container's proxy variables always name the proxy, so under `none` nothing resolves and nothing leaves. A workspace whose container exists is refused with `WORKSPACE_EXISTS`, and so is a start of one whose container already runs. A call the engine refuses is `ENGINE_REFUSED` with the engine's message, and an engine that does not answer is `DOCKER_UNAVAILABLE`. An operation on a container without this home's and profile's labels fails with `NOT_FOUND`. `workspace.remove` removes the containers, both networks and the helper directory and leaves the workspace root untouched.

Before every `workspace.start` the supervisor checks the containers again: the owner labels, the root mount through `recheckMountedRoot`, the helper directory and its channel, the mounts and the network C9 allows, and each inspect record against the body `workspace.create` builds, image, user and every setting included, with the limits the container records in its `delorun.limits` label, so a limit the machine raised after creation is refused with `LIMITS_MISSING`. A container that fails is not started. The channel is the one host path a workspace may add to, so at each start it is emptied of the helper's sockets an earlier session left and refused with `ROOT_REFUSED` when it holds anything else; commands in the container write there, so host-side code that uses it, such as the S2 helper's client, must never follow a path inside it.

`workspace.start` then gates the container it just started from inside ([`confine.ts`](src/confine.ts), C9's containers, networks and roots sections), and requires both halves, because either alone can be fooled. The inspect record, read again after the probes, must carry only the binds C9 allows — the resolved root at its own path, and the helper's directory read-only with its channel writable below it; the engine's own `/etc/hosts`, `/etc/hostname` and `/etc/resolv.conf` are not among the record's mounts, so a bind at one of those destinations is refused, and a mount's mode is read from the record's `RW`, where anything but `false` counts as writable — no mount source in the OS home, the Delorun home or a Docker socket, and the container's own internal network alone, with none of the host's namespaces. One fixed probe command per property then reads the container's own view by its exit code alone: empty capability sets, `no-new-privileges`, seccomp, a read-only root, the workspace root writable, the helper's directory read-only with its channel writable, and no writable mount besides the root, the channel, `/tmp` and the engine's own filesystems and files, the Delorun home and the machine's Docker sockets absent, a tmpfs `/tmp` of the preset's size, the preset's cgroup limits, the workspace user, and no default route on an interface other than `lo`. A container that fails a mount, a setting, the network or a probe, or whose probe could not run or finish, is stopped and removed with its networks and the helper's directory; the refusal is `ROOT_REFUSED` for a mount and `LIMITS_MISSING` for the rest, and `ENGINE_REFUSED` for a container that did not stay running or a probe or another engine call the engine refused. The workspace then reports `failed` with that code in `reason` until `workspace.create` makes it again, and a retired workspace is never started: `workspace.inspect` reports it `failed` with the same code even when a removal that failed left its container behind, and the next start is refused with that code. The probes read no output back, so a probe command never carries a secret and nothing the container shows leaves it.

Every Engine API call has the deadline `engineCallMs` and every pull `pullMs`; a call past its deadline is `DOCKER_UNAVAILABLE` and a pull `IMAGE_PULL_FAILED`. A pull's progress stream is read line by line, so its length is not bounded.

## The operational log

`openSupervisorLog` opens `logs/supervisor-<profile>/supervisor.log` with the start id, and the process registers its token with the log's redactor before anything is logged. Each request writes one record with the operation, the workspace id and the outcome; a refused authentication is logged without the presented value, and no record carries a request body, a credential or an environment value. `captureSupervisorOutput` routes the process's own standard output and standard error into the same log. C20's cross-surface denial suite runs over this surface through the driver in `tests/log-driver.ts`.

## Not implemented

- A launch by a shipped command: `delorun start` passes no supervisor setup, and no setup step writes the roots file.
- The S2 helper (`helper.start`), the S3 container (`s3.*`) and credential forwarding are refused with `SHAPE_UNAVAILABLE`.
- The egress proxy program is the S2 image's, which does not ship, so the proxy container does not start, and `egress-allowlist` is reported `unknown`.
- Windows named pipes with C1's DACL: the supervisor listens only on a Unix socket.

## Tests

`node_modules/.bin/vitest run --config delorun/vitest.config.ts delorun/packages/supervisor` runs the specs that need no Docker engine: the socket, framing and token checks, the closed schema, the root refusals, the launched process, the pure parts, and the confinement specs. `node_modules/.bin/vitest run --config delorun/vitest.docker.config.ts delorun/packages/supervisor` runs the Docker specs (`*.docker.spec.ts`) against the active context's engine with a stand-in S2 image built from `tests/fixtures/s2-image` and tagged under C9's repository name for the run; every container, network and tag they create is removed afterwards.

The confinement specs run each sandbox dialect the host provides through upstream's sandbox provider. A dialect whose profile does not express C1's `home-read` rule, found by a probe that reads a fixture under the home, is reported skipped with that reason, as is Landlock where its launcher is not usable. One spec applies C1's bwrap mechanism as the contract states it, to show that the socket and the token file lie where that mechanism hides them.
