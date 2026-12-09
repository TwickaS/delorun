/**
 * Every shake scenario, in the order a run takes them. Adding a scenario is a module in this folder and a line here.
 *
 * @module @delorun/shake/scenarios
 */
import { checkScenarioList } from '../src/options.ts'
import type { Scenario } from '../src/scenario.ts'
import agentSeat from './agent-seat.ts'
import carryUpdate from './carry-update.ts'
import changeLoop from './change-loop.ts'
import chatKnowsItsDelorun from './chat-knows-its-delorun.ts'
import chatsMove from './chats-move.ts'
import devicePairs from './device-pairs.ts'
import dshPlugin from './dsh-plugin.ts'
import firstChat from './first-chat.ts'
import installFromNpm from './install-from-npm.ts'
import installTrust from './install-trust.ts'
import localModel from './local-model.ts'
import moveToAnotherComputer from './move-to-another-computer.ts'
import packs from './packs.ts'
import pluginsSurvive from './plugins-survive.ts'
import restartKeepsChats from './restart-keeps-chats.ts'
import studioRestartContinuesTurn from './studio-restart-continues-turn.ts'
import settingsByAsking from './settings-by-asking.ts'
import updateFromPrevious from './update-from-previous.ts'
import updatePausesChats from './update-pauses-chats.ts'
import updateRollback from './update-rollback.ts'
import updateRollsBack from './update-rolls-back.ts'

/** The scenarios. */
export const SCENARIOS: readonly Scenario[] = checkScenarioList([
  restartKeepsChats,
  firstChat,
  studioRestartContinuesTurn,
  chatKnowsItsDelorun,
  dshPlugin,
  localModel,
  devicePairs,
  installTrust,
  installFromNpm,
  pluginsSurvive,
  packs,
  moveToAnotherComputer,
  chatsMove,
  updateRollsBack,
  updateFromPrevious,
  updateRollback,
  updatePausesChats,
  settingsByAsking,
  agentSeat,
  changeLoop,
  carryUpdate,
])
