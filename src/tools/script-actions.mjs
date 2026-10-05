/**
 * `computer_script` actions.
 *
 * The dispatcher built here is the load-bearing piece: a script does not get a second, faster route
 * into the desktop, it gets *the same* route the model uses. `call` looks the tool up in the live
 * definitions and invokes it exactly as `defineFamilyTool` would, so a script can do nothing the
 * tools cannot, and a new action is reachable from a script the day it is registered.
 *
 * @module computer-use/tools/script-actions
 */
import { resolve } from 'node:path'
import * as automation from '../core/automation.mjs'
import * as match from '../core/match.mjs'
import * as png from '../core/png.mjs'
import * as quit from '../core/quit.mjs'
import * as script from '../core/script.mjs'
import * as space from '../core/space.mjs'
import * as vision from '../core/vision.mjs'
import { ScriptError, listScripts, readScript, runScript, saveScript } from '../core/script.mjs'
import { renderScriptGuide } from './script-guide.mjs'
import { ComputerUseError } from './shared.mjs'

/**
 * The core modules a script may compute with.
 *
 * The first four are pure: a script writing its own loop over `match` or `png` touches nothing and
 * cannot fail in a way that surprises anyone. `automation` is different in kind — it is the layer the
 * tools are built on, so it reaches the desktop without the guards the tools add: one process spawn per
 * call, no arrival check, no foreground check, no ownership check.
 *
 * It is here because a budget can be smaller than a guard: the tools cost four to six spawns per click,
 * and a script that has to finish inside three seconds cannot afford them. Reaching for it is a
 * decision a script makes explicitly, and the guide says so; the tool actions remain the default path,
 * and they remain the ones with the pitfalls written down.
 *
 * `quit` is a composed capability rather than a building block: match an application's tray icon, or
 * find it the slow way and remember it. It is what makes a "quit through the tray" script two lines
 * long, and it is shared with the plugin that needs the same thing — one implementation, not two.
 */
export const SCRIPT_CORE = Object.freeze({ automation, match, png, quit, space, vision })

/**
 * Turn a core refusal into the tool layer's error type, keeping the message.
 * @param {Error} error - whatever was thrown.
 * @returns {never} always throws.
 */
function refuse(error) {
  if (error instanceof ScriptError) throw new ComputerUseError(`computer_script: ${error.message}`)
  throw error
}

/**
 * Build the `computer_script` action table.
 * @param {object} config - normalized plugin config.
 * @param {object} logger - the host plugin's logger.
 * @param {() => object[]} getDefinitions - every live tool definition. A thunk because this tool is
 *   itself one of them: at construction time the list is incomplete, at call time it is not.
 * @returns {Record<string, Function>} action handlers.
 */
export function createScriptActions(config, logger, getDefinitions) {
  /** The library directory this call works in: the configured one, or one the caller named. */
  const dirFor = (args, context) => {
    const requested = typeof args.dir === 'string' && args.dir.trim() !== '' ? args.dir.trim() : null
    if (requested === null) return config.scripts.dir
    return resolve(context.cwd, requested)
  }

  /**
   * The dispatcher a script is handed.
   *
   * `computer_script` is left out on purpose and the core refuses it too; the shorthand names are
   * accepted because a script that already reads `locate.click_image(...)` should be able to write
   * `call("locate", { action: "click_image", … })` without a second rule to remember.
   */
  const dispatcher = (context) => {
    const definitions = getDefinitions()
    const byName = new Map(definitions.map((definition) => [definition.name, definition]))
    const resolveTool = (tool) => byName.get(tool) ?? byName.get(`computer_${tool}`) ?? null

    return async (tool, args = {}) => {
      const definition = resolveTool(tool)
      if (definition === null) {
        throw new ScriptError(
          `脚本调用了不存在的工具 ${JSON.stringify(tool)}。可用：${definitions.map((entry) => entry.name.replace(/^computer_/, '')).join(', ')}。`,
        )
      }
      if (definition.name === 'computer_script') {
        throw new ScriptError('脚本不能调用 computer_script（步数与超时会被绕过）。需要复用就把它展开成工具调用。')
      }
      return definition.execute(args, context)
    }
  }

  return {
    /**
     * What is in the library, without executing anything.
     * @param {object} args - the tool arguments.
     * @param {object} context - the tool context.
     * @returns {Promise<object>} the library listing.
     */
    async list(args, context) {
      const dir = dirFor(args, context)
      const listing = listScripts(dir)
      return {
        action: 'list',
        dir: listing.dir,
        exists: listing.exists,
        count: listing.scripts.length,
        scripts: listing.scripts,
        note:
          listing.scripts.length === 0
            ? `这个目录里还没有脚本（${listing.dir}）。用 save 放一个进去：源码必须 export default 一个 async 函数，运行时会把它接上全部工具。写之前先读 computer_script {action:"guide"}。`
            : 'stale:true 表示文件在保存之后被改过，索引里的说明可能已经不是它现在的行为——用 read 看源码，不要只看 description。',
      }
    },

    /**
     * One script's source, without running it.
     * @param {object} args - the tool arguments.
     * @param {object} context - the tool context.
     * @returns {Promise<object>} the source and what the module exports.
     */
    async read(args, context) {
      const dir = dirFor(args, context)
      try {
        const result = readScript(dir, args.name)
        return {
          action: 'read',
          ...result,
          note: '源码直接读回来的，没有执行。meta 是用正则从源码里取的对象字面量，不是 import 出来的——import 会运行它。',
        }
      } catch (error) {
        return refuse(error)
      }
    },

    /**
     * Write a script into the library, or replace the one with that name.
     * @param {object} args - the tool arguments.
     * @param {object} context - the tool context.
     * @returns {Promise<object>} what was written.
     */
    async save(args, context) {
      const dir = dirFor(args, context)
      try {
        // The description and the expected arguments come from the module's own `meta`, which is the
        // only copy: a second one passed in here would be a second thing to keep in step with the file.
        const written = saveScript(dir, { name: args.name, source: args.source })
        logger.info(`computer-use: 保存脚本 ${written.name}（${written.bytes} B，${written.created ? '新建' : '覆盖'}）`)
        return {
          action: 'save',
          ...written,
          note: `已写入 ${written.path}。下次运行前可以先用 run 试；改了源码再 run 会重新加载（运行时按文件时间戳做缓存键）。`,
        }
      } catch (error) {
        return refuse(error)
      }
    },

    /**
     * Run a script by name, or run source handed in directly.
     * @param {object} args - the tool arguments.
     * @param {object} context - the tool context.
     * @returns {Promise<object>} the record of the run.
     */
    async run(args, context) {
      const dir = dirFor(args, context)
      const hasSource = typeof args.source === 'string' && args.source.trim() !== ''
      if (!hasSource && (typeof args.name !== 'string' || args.name.trim() === '')) {
        throw new ComputerUseError('computer_script run: 需要 "name"（库里的脚本）或 "source"（直接运行的源码）。')
      }

      let record
      try {
        record = await runScript({
          dir,
          name: hasSource ? undefined : args.name,
          source: hasSource ? args.source : undefined,
          args: args.args !== undefined && args.args !== null && typeof args.args === 'object' ? args.args : {},
          call: dispatcher(context),
          definitions: getDefinitions(),
          core: SCRIPT_CORE,
          timeoutMs: Number.isFinite(Number(args.timeoutMs)) ? Number(args.timeoutMs) : config.scripts.timeoutMs,
          maxSteps: Number.isFinite(Number(args.maxSteps)) ? Number(args.maxSteps) : config.scripts.maxSteps,
          cwd: context.cwd,
        })
      } catch (error) {
        return refuse(error)
      }

      logger.info(
        `computer-use: 脚本 ${record.script.name} ${record.ok ? '跑完' : '失败'}：${record.stepCount} 步，${record.elapsedMs} ms` +
          `${record.error === null ? '' : `（${record.error.kind}: ${record.error.message}）`}`,
      )
      return {
        action: 'run',
        ...record,
        note: record.ok
          ? '每一步都记在 steps 里（工具、动作、耗时、结果预览）。脚本自己的返回值在 returned；它有没有做对，要看它读到的证据，而不是看 ok。'
          : `脚本在第 ${record.stepCount} 步停下：${record.error.message}。steps 里最后一条就是失败的调用——修好它，或者把它要的前提取好，再跑一次。`,
      }
    },

    /**
     * How to write one: the shape of the file, the API, the limits, and a worked example.
     * @returns {Promise<object>} the authoring reference.
     */
    async guide() {
      const listing = listScripts(config.scripts.dir)
      return {
        action: 'guide',
        dir: config.scripts.dir,
        count: listing.scripts.length,
        text: renderScriptGuide({
          definitions: getDefinitions(),
          dir: config.scripts.dir,
          limits: { timeoutMs: config.scripts.timeoutMs, maxSteps: config.scripts.maxSteps },
          scripts: listing.scripts,
          core: SCRIPT_CORE,
        }),
      }
    },
  }
}
