---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-09-seat-notice-params

English | [中文](2026-12-09-seat-notice-params.zh.md)

## Summary

Adds the optional `params` field to the `external-agent/notice` event: the values a live agent chat's notice is worded with (agent, model, tool and reason, stage and exit), so the studio can show the notice in the person's language.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-09-seat-notice-params
baseline: false
changes:
  - root: "event:external-agent/notice"
    previous: "2026-11-20-seat-state-events"
    after: "82d877371bb46c5dffbac6067046251efde827b9a755a1fcfd42bce905bf36ea"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

The field is optional and every other field is unchanged. A notice written before it has no `params`: the studio shows its English `text`, as the notice was written. An older build reading a log with the field admits the event by its type and reads no notice field on the Host; its studio draws no notice row, so the extra field is never read. No reader treats the field as required, and its absence keeps the old behaviour.

<a id="verification"></a>
## Verification

vitest run delorun/packages/plugin-agent-seats: 525 tests passed, among them state/mount.spec.ts and relay-wiring.spec.ts, which expect each notice's params, state/read-path.spec.ts, which reads the seat events back through the JSONL store, and seat-notice.client.spec.tsx, which shows a notice without params with its English text.

<a id="dev-note"></a>
## Dev Note

None.
