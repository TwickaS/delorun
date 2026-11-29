---
description: "Types-only package holding Delorun's switch registry and its base tag, as specified by contract C16; setup's prompts answer reads it."
---

# @delorun/contract-parity-composition

English | [中文](README.zh.md)

## Summary

This types-only package exports Delorun's switch registry and the upstream base tag whose behaviour the parity values describe. Setup's prompts answer (`promptRows` in `@delorun/setup-apply`) reads each switch's parity value from here, so every switch id and parity value has one definition. The specification is [contract C16](../../docs/contracts/c16-parity-composition.md).

## Exports

- `PARITY_SWITCHES`: the registry, with one entry per model-visible Delorun change and one for the doctor's feature switch. A built entry names its Config field and the source files whose model-visible contributions it turns off; a planned entry names the work package that builds it.
- `ParitySwitchEntry`, `BuiltParitySwitch`, `PlannedParitySwitch` and `ParitySwitchField`: the entry types and the field of a built switch, which is a boolean Config field (`ParityBooleanField`) or the presence of a key on the module's row (`ParityPresenceField`).
- `ParitySwitch` and `ParitySwitchId`: the declared entry type and the id union derived from the registry.
- `PARITY_REGISTRY_VERSION` and `PARITY_BASE_TAG`: the registry version and the upstream base tag.

No check holds the registry against the switch fields in the tree.

## Limits

The package has no runtime code and no dependencies. A change to an entry follows the compatibility section of the contract.
