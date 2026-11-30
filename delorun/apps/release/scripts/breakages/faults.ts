/**
 * The planted breakages, in the order the stage 1 brief lists them, each with its variants beside it.
 *
 * @module breakages/faults
 */
import type { Fault } from './fault.ts'
import { badSetting, badSettingYaml } from './faults/bad-setting.ts'
import { damagedBuildCache } from './faults/damaged-build-cache.ts'
import { fullDisk } from './faults/full-disk.ts'
import { blankPage, coreEdit } from './faults/harness.ts'
import { damagedChat, invalidKey } from './faults/model.ts'
import { blankPageLive, coreEditByHand } from './faults/runtime-edits.ts'
import { pluginExitLinked, pluginThrows, registryPlugin, registryPluginExit, registryPluginPatch, takenPortWithChange } from './faults/plugins.ts'
import { takenPort } from './faults/taken-port.ts'

export const FAULTS: readonly Fault[] = [
  badSetting,
  badSettingYaml,
  pluginThrows,
  pluginExitLinked,
  coreEdit,
  coreEditByHand,
  blankPage,
  blankPageLive,
  takenPort,
  takenPortWithChange,
  damagedBuildCache,
  registryPlugin,
  registryPluginPatch,
  registryPluginExit,
  fullDisk,
  invalidKey,
  damagedChat,
]
