/**
 * Registers every model-facing `computer_*` tool.
 *
 * The surface is grouped by what the caller is doing — looking, finding, pointing, typing — with an
 * `action` dispatcher, because every schema enters the model context on every turn. The resident
 * schemas carry only what a choice needs; `computer_guide` renders the full reference (arguments,
 * returns, cost, hazards, examples, recipes) on demand from the same registry the schemas are built
 * from.
 *
 * The tool list itself comes from that registry, so a tool cannot be registered without being
 * documented, and cannot be documented without being registered.
 *
 * @module computer-use/tools
 */
import { TOOL_ORDER } from './registry.mjs'
import { createEnvTool } from './env.mjs'
import { createEnvActions } from './env-actions.mjs'
import { createGuideTool } from './guide.mjs'
import { createScreenTool } from './screen.mjs'
import { createScreenActions } from './screen-actions.mjs'
import { createWindowTool } from './window.mjs'
import { createWindowActions } from './window-actions.mjs'
import { createLocateTool } from './locate.mjs'
import { createLocateActions } from './locate-actions.mjs'
import { createOcrReadTool } from './ocr-read.mjs'
import { createOcrReadActions } from './ocr-read-actions.mjs'
import { createMouseTool } from './mouse.mjs'
import { createMouseActions } from './mouse-actions.mjs'
import { createKeyboardTool } from './keyboard.mjs'
import { createKeyboardActions } from './keyboard-actions.mjs'
import { createTrayTool } from './tray.mjs'
import { createTrayActions } from './tray-actions.mjs'
import { createScriptTool } from './script.mjs'
import { createScriptActions } from './script-actions.mjs'

/** Every tool name this plugin registers, in the order the surface presents them. */
export const TOOL_NAMES = [...TOOL_ORDER]

/**
 * Build every tool definition.
 *
 * Each family pairs a schema module (what the model sees) with an actions module (what actually
 * runs). Keeping them apart means the schema can be read and reviewed on its own, and that the
 * desktop is never reachable except through an action.
 *
 * `computer_guide` is built last and handed a thunk, because it is itself one of the tools it
 * documents: at construction time the list is incomplete, at call time it is not. `computer_script`
 * is handed the same thunk for a stronger reason: the dispatcher a script calls through *is* this
 * list, so a script can reach every tool that exists and nothing that does not.
 *
 * @param {object} config - normalized plugin config.
 * @param {object} logger - the host plugin's logger.
 * @returns {object[]} raw tool definitions.
 */
export function toolDefinitions(config, logger) {
  const definitions = [
    createEnvTool(createEnvActions(config, logger)),
    createScreenTool(createScreenActions(config, logger)),
    createWindowTool(createWindowActions(config, logger)),
    createLocateTool(createLocateActions(config, logger)),
    createOcrReadTool(createOcrReadActions(config, logger)),
    createMouseTool(createMouseActions(config, logger)),
    createKeyboardTool(createKeyboardActions(config, logger)),
    createTrayTool(createTrayActions(config, logger)),
  ]
  definitions.push(createScriptTool(createScriptActions(config, logger, () => definitions)))
  definitions.push(createGuideTool(() => definitions))

  const rank = (definition) => {
    const index = TOOL_ORDER.indexOf(definition.name)
    return index < 0 ? TOOL_ORDER.length : index
  }
  return definitions.sort((left, right) => rank(left) - rank(right))
}

/**
 * Register every tool on a context that already carries the `tools` service.
 *
 * A failing registration must not take the whole plugin down: the others are still useful, and the
 * failure is reported to the log.
 *
 * @param {object} toolsCtx - the sub-context providing `tools`.
 * @param {object} config - normalized plugin config.
 * @param {object} logger - the host plugin's logger.
 * @returns {{registered: string[], failed: {name: string, error: string}[]}} the outcome.
 */
export function registerTools(toolsCtx, config, logger) {
  const registered = []
  const failed = []
  for (const definition of toolDefinitions(config, logger)) {
    try {
      toolsCtx.tools.register(definition)
      registered.push(definition.name)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      failed.push({ name: definition.name, error: message })
      logger.error(`computer-use: 注册工具 ${definition.name} 失败：${message}`)
    }
  }
  logger.info(`computer-use: 已注册 ${registered.length} 个工具：${registered.join(', ')}`)
  return { registered, failed }
}
