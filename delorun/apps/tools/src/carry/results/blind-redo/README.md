# Blind redo, 2026-12-01

A fresh agent (Claude Sonnet, effort high) that never saw the corpus patches redid the four conflicting changes. It worked from the request text alone, at the point where each conflicted, in clean clones with nothing installed. It was told not to read outside its four checkouts. Each diff here is its edit. The times are the agent's own `date +%s` stamps around each edit; the whole run took 77 s.

| Id | Point | Seconds | The change's check | Read against the request |
|---|---|---|---|---|
| c05 | 11-12 | 18 | fails | meets it: strips `utm_` in the web_fetch tool's argument parsing (`tool-web`), one layer above where the original edit and its check sit (the `web-fetch-http` provider) |
| c06 | 10-15 | 20 | passes (2/2) | meets it |
| c07 | 10-29 | 10 | passes (2/2) | meets it; it also noted that a tool help text would now read "every 1 minutes" for the default spacing |
| c09 | 11-12 | 7 | passes (1/1) | meets it |

The c05 check ran in its maintained form (`../corpus/maintained-checks/carry-c05.spec.ts.txt`), because the original imports a helper removed on 10-22. c06's check was moved with its package into `packages/experimental/tool-terminal/tests/`.
