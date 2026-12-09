---
name: check-in-the-studio
description: Use when checking a Delorun change in the running studio by hand-driven browser steps or still screenshots, on a loopback address with a scratch home, before the change reaches `main`.
---

# Check in the studio

`delorun/apps/tools/src/studio-browser.ts` drives a browser against a studio on this computer. It opens a page at a chosen viewport and colour scheme, runs JSON steps or a Playwright-style script and takes screenshots. Use it to look at a change in the running studio and to take the pictures a review needs. It is not a test: the automated lanes (`tests:web-changed` and the Web e2e specs) prove behaviour, and [test-reliability](../test-reliability/SKILL.md) owns how those are written. The tool also writes a WebM with `--record`; this skill covers stills only.

The tool goes through the `StudioBrowser` interface in `delorun/apps/tools/src/studio-browser/adapter.ts`. Two adapters exist:

- `playwright` (the default) runs the headless Chromium of the repository's Playwright install. It has no profile and no sign-ins, and it aborts every request that leaves the studio's origin.
- `browse` drives the person's own Chrome through the `browse` command-line tool. It needs a version with the `doctor`, `session` and `execute` commands, which `check --adapter browse` reports, and it runs only `--file` and `--code` scripts. It acts in a real profile with real sign-ins, so prefer `playwright` unless the task needs the real browser.

## Use a scratch home

Never point the studio you test at the home of a person's own install. `DELORUN_HOME` and `DSH_HOME` are inherited, so a scratch home set through `HOME` alone is still the real home: Delorun resolves its home from `DELORUN_HOME` first, and upstream's tools read `DSH_HOME`. In the shell that starts the studio, set `DELORUN_HOME` to a new empty folder (mode 0700), and either set `DSH_HOME` to the same folder or remove it with `env -u DSH_HOME`. Print both variables before you start, and confirm the studio's folders appear under the scratch home and not the real one.

Remove `NODE_PATH` too when the studio starts under the machine queue run from another checkout, such as `~/delorun/code/node_modules/.bin/tsx …/with-slots.ts`. That checkout's `tsx` shim sets `NODE_PATH` to its own `node_modules`, and the studio inherits it. It then resolves its required plugins from that checkout. It refuses them as "not this Delorun's own copy" and does not start. Unset it in the shell that starts the studio (`unset NODE_PATH` or `env -u NODE_PATH`).

Then:

1. Once per machine, install the browser the `playwright` adapter drives: `pnpm exec playwright install chromium`. `studio-browser.ts check` reports when it is missing.
2. Build what a studio from source needs: `pnpm run build:artifacts`, then `pnpm --filter "./delorun/packages/*" run build`. Without the second, the Delorun plugins fail to import and the studio starts without its sidebar, settings and onboarding. Run both [through the queue](../share-the-machine/SKILL.md) with `--disk`.
3. Set the home up without questions on a free port: `delorun setup --yes --port <n>`, or give the answers with `--config <file>`. From source, `node --import tsx/esm delorun/apps/cli/src/bin.ts <command>` runs each `delorun` command in this list.
4. Start it with `delorun start --foreground` and print the one-time sign-in link with `delorun open --print`. The link signs in once and belongs to the scratch home only; never paste it into a log, a pull request or a message.

The [demonstration home](../../../delorun/apps/tools/README.md#the-demonstration-home-and-the-pictures) builds a home with invented chats and projects for the product's pictures, and says how to serve it with no model key and no outside request.

## Commands

Run from the repository root.

```sh
node_modules/.bin/tsx delorun/apps/tools/src/studio-browser.ts check [--adapter <id>]
node_modules/.bin/tsx delorun/apps/tools/src/studio-browser.ts run --url <studio url> \
  [--file <script.js> | --code '<js>'] [--steps <steps.json>] [--viewport 1440x900] [--scheme light|dark] \
  [--screenshot <out.png>] [--record <out.webm>] [--timeout-ms 60000] [--adapter <id>]
```

`check` prints the adapter and its status and exits 0 when it can run. `run` prints what the script returns. Exit codes: 0 done, 1 the script or browser failed, 2 a usage error (bad flags, a non-loopback URL, an unknown adapter, `--screenshot` not ending in `.png`, `--record` not ending in `.webm`). It needs at least one of `--file`, `--code`, `--steps` and `--screenshot`; `--file` and `--code` exclude each other. `--adapter` falls back to the `DELORUN_STUDIO_BROWSER` variable, then to `playwright`.

A `playwright` run goes in this order: open the studio's origin (a sign-in link in `--url` is followed from inside the page), wait until the network is idle, run the steps, run the script, take the `--screenshot`. The viewport defaults to 1440x900 and the scheme to light.

A script is the body of an async function that receives Playwright's `page` and may return a JSON value:

```js
await page.waitForSelector('main')
return await page.title()
```

A steps file is a JSON array, each step with one key (`goto`, `click`, `type`, `press`, `waitFor`, `waitMs`, `screenshot`):

```json
[
  { "click": "text=English" },
  { "type": { "selector": "input[name=key]", "text": "hello" } },
  { "press": "Enter" },
  { "waitFor": "main" },
  { "goto": "/settings" },
  { "screenshot": "shots/settings.png" }
]
```

## Take still pictures

A picture is evidence only when it shows a state you verified. Capture three to six states of one run, from one scratch home, in one viewport:

- Wait for a unique, meaningful locator (`waitFor`) before each `screenshot` step. A fixed `waitMs` may hold a state for reading after it is verified, but it never proves readiness.
- Name the files in order (`00-initial.png`, `01-typed.png`) and keep one viewport and one crop, so the pictures compare.
- Take each screen at both widths and both schemes when the change touches layout or colour:

```sh
for scheme in light dark; do for size in 1440x900 390x844; do
  node_modules/.bin/tsx delorun/apps/tools/src/studio-browser.ts run --url "<sign-in link>" \
    --viewport $size --scheme $scheme --screenshot "shots/welcome-${size%x*}-$scheme.png"
done; done
```

- A sign-in link is good for one use and one minute, so print a fresh one for each run.
- Look at the whole picture before you attach it: no secret, no key, no personal data, no real path, no other tab or notification. Keep pictures in the git-ignored `.playwright-mcp/` folder until a reviewer asks for them, and never commit one that is not part of the change.
- Say in the pull request which home and which commit a picture shows, and whether a real model answered; a placeholder key means no model did.

### Sign-in links with the `browse` adapter

A `browse` script that navigates straight to a sign-in link gets a 401, because that navigation sends `Sec-Fetch-Site: cross-site`. Load the studio origin's root first, then navigate from inside the page: `await page.evaluate(link => { location.href = link }, link)`. A `browse` script does not write files: `page.screenshot({ path })` is refused outside its own roots, so take pictures with the `playwright` adapter's `--screenshot`.

## Rules

- Only loopback studio addresses (`127.0.0.1`, `localhost`, `[::1]`) are reachable, and nothing widens that. Do not edit the check to allow another host.
- The `browse` adapter uses its own session, limited to the studio's origin, and deletes it. After a failure, confirm with `browse session list` that no `delorun-studio-` session remains. Never adopt, read or close a tab the run did not open.
- Use a live model or provider only with the owner's approval ([ask first](../../../AGENTS.md#rules-no-check-can-enforce)), and never a real `claude` or `codex` under the owner's sign-in ([conduct](../../../AGENTS.md#conduct-on-a-shared-machine)).
- To add an adapter, implement `StudioBrowser` (`id`, `check()`, `run(spec)`) and add it to `ADAPTERS` in `adapter.ts`.
