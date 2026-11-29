---
description: "只含类型的包，保存 Delorun 的开关注册表及其基线标签，规格见约定 C16；设置的提示回答读取它。"
---

# @delorun/contract-parity-composition

[English](README.md) | 中文

> 英文页面是当前版本；本页可能落后于它。

## 摘要

本只含类型的包导出 Delorun 的开关注册表，以及对等取值所描述的上游基线标签。设置的提示回答（`@delorun/setup-apply` 中的 `promptRows`）从这里读取每个开关的对等取值，因此每个开关 id 与对等取值只有一处定义。规格见[约定 C16](../../docs/contracts/c16-parity-composition.zh.md)。

## 导出

- `PARITY_SWITCHES`：注册表，每项对模型可见的 Delorun 变更对应一条记录，另有一条记录对应 doctor 的功能开关。已构建的记录给出其 Config 字段，以及它所关闭的对模型可见贡献所在的源文件；计划中的记录给出构建它的工作包。
- `ParitySwitchEntry`、`BuiltParitySwitch`、`PlannedParitySwitch` 与 `ParitySwitchField`：记录类型，以及已构建开关的字段，即布尔 Config 字段（`ParityBooleanField`），或模块所在行上某个键的存在（`ParityPresenceField`）。
- `ParitySwitch` 与 `ParitySwitchId`：声明的记录类型，以及由注册表推导出的 id 联合类型。
- `PARITY_REGISTRY_VERSION` 与 `PARITY_BASE_TAG`：注册表版本与上游基线标签。

没有任何检查再把注册表与本仓库中的开关字段相核对。

## 限制

本包没有运行时代码，也没有依赖。对记录的任何变更，遵循该约定的兼容性一节。
