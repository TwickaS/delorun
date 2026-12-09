---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-09-seat-notice-params

[English](2026-12-09-seat-notice-params.md) | 中文

## 概述

为 `external-agent/notice` 事件新增可选字段 `params`：用来表述实时智能体聊天通知的值（智能体、模型、工具及原因、阶段及退出情况），以便 studio 用本人的语言显示通知。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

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
## 兼容性

该字段是可选的，其他字段都不变。在它之前写入的通知没有 `params`：studio 显示通知写入时的英文 `text`。读取带有该字段的日志的旧版本按类型接受该事件，在 Host 上不读取任何通知字段；它的 studio 不画通知行，因此从不读取这个额外字段。没有读取方把该字段视为必需，缺失时保持原来的行为。

<a id="verification"></a>
## 验证

vitest run delorun/packages/plugin-agent-seats：525 个测试通过，其中 state/mount.spec.ts 和 relay-wiring.spec.ts 期望每条通知的 params，state/read-path.spec.ts 通过 JSONL 存储读回席位事件，seat-notice.client.spec.tsx 对没有 params 的通知显示其英文文本。

<a id="dev-note"></a>
## 开发备注

无。
