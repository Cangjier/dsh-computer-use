/**
 * Solidifying a way of working into a file, and running that file with every capability in reach.
 *
 * The plugin has no routines and this module does not add any: it adds a *place to put them* and an
 * executor. The difference matters, because it is the difference between a plugin that decides how a
 * job is done and a caller that does. A script here is written by the caller — DSH, or the person
 * using it — saved under a name, and run by that name; the plugin supplies the steps it already had,
 * the limits, and the record of what happened.
 *
 * ## What a script is
 *
 * One ESM file exporting a default async function. Everything it may do arrives as the single
 * argument, so nothing is reached through a global:
 *
 * ```js
 * export const meta = { description: '按图片点掉保存按钮', args: { window: '标题片段' } }
 * export default async function ({ call, locate, log, args }) {
 *   const window = await call('computer_window', { action: 'find', title: args.window })
 *   log(`窗口 ${window.window.handle}`)
 *   const hit = await locate.click_image({ template: 'tmp/icons/save.png', handle: window.window.handle })
 *   return { clicked: hit.clicked, at: hit.at }
 * }
 * ```
 *
 * ## Why the capabilities cannot drift
 *
 * The `call` function a script is handed is the same dispatcher the model-facing tools use, so every
 * tool and every action is reachable by construction and a new action is reachable the day it is
 * registered. The namespaces beside it (`screen`, `mouse`, `locate`, …) are generated from the live
 * tool definitions for the same reason — there is no second list to keep in step.
 *
 * ## What is not promised
 *
 * A script runs in this process, with this process's privileges: it can import anything, read any
 * file, and reach any API. There is no sandbox here and there is no pretending otherwise — the
 * `node:vm` module is not a security boundary, and a promise of safety that cannot be kept is worse
 * than a documented absence of one. What is promised is narrower and true: a name resolves inside one
 * directory, a step budget and a deadline are enforced at every call, and everything the script did
 * is reported afterwards.
 *
 * The deadline is cooperative: it is checked at each step. A script that calls the interface is
 * stopped at the next boundary; a script that spins in a loop of its own cannot be.
 *
 * @module computer-use/core/script
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { sharedPath } from './home.mjs'

/** Raised when a script cannot be listed, read, saved or run, with the reason attached. */
export class ScriptError extends Error {
  /**
   * @param {string} message - what failed and what would fix it.
   */
  constructor(message) {
    super(message)
    this.name = 'ScriptError'
  }
}

/**
 * Where scripts live unless the configuration says otherwise.
 *
 * The shared plugin home rather than the plugin's own checkout: a script is something the *machine's
 * owner* accumulates, like a bookmark, and it must survive a plugin update, a fresh clone and a
 * different working directory. `DSH_PLUGIN_HOME` moves all of it in one step.
 */
export const DEFAULT_SCRIPTS_DIR = sharedPath('computer-use', 'scripts')

/** The file the library's descriptions are cached in, so listing never has to execute anything. */
export const INDEX_FILE = '.index.json'

/** A script name a caller may type: one path segment, no dots at the front, no separators. */
const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/

/** A source file larger than this is refused: at that size it is a program, not a scenario. */
const MAX_SOURCE_BYTES = 256 * 1024

/** Defaults for the two limits, both overridable by configuration and per call. */
export const SCRIPT_LIMITS = Object.freeze({ timeoutMs: 300_000, maxSteps: 200 })

/** How much of one step's arguments and result is kept in the record. */
const STEP_PREVIEW_CHARS = 400

/** How large a script's return value may be before it is stored as a preview. */
const RETURNED_LIMIT_CHARS = 20_000

/**
 * Check a script name, and refuse anything that is not one path segment.
 *
 * The rule exists so that `run` can take a *name* rather than a path: a name that cannot contain a
 * separator or start with a dot cannot reach out of the scripts directory, and that is the whole
 * guard. A caller who genuinely wants to run a file elsewhere passes `dir`.
 *
 * @param {unknown} name - the candidate.
 * @returns {string} the name, unchanged.
 * @throws {ScriptError} when it is not usable as a name.
 */
export function checkScriptName(name) {
  const value = typeof name === 'string' ? name.trim() : ''
  if (value === '') throw new ScriptError('脚本名不能为空。')
  if (!NAME_PATTERN.test(value)) {
    throw new ScriptError(
      `脚本名 ${JSON.stringify(value)} 不可用：只能用 a-z 0-9 . _ -，首字符是字母或数字，最长 64 字符。` +
        '名字是一段路径，不是路径本身——要在别处运行请用 dir 参数。',
    )
  }
  return value
}

/**
 * Read the library index, which caches each script's own description.
 *
 * A missing or broken index is not an error: it is a cache, and the scripts themselves are the
 * truth. It exists for one reason — `list` must not import every script to describe it, because
 * importing executes the file.
 *
 * @param {string} dir - the scripts directory.
 * @returns {{scripts: Record<string, object>}} the index.
 */
function readIndex(dir) {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, INDEX_FILE), 'utf8'))
    return parsed !== null && typeof parsed === 'object' && parsed.scripts !== null && typeof parsed.scripts === 'object'
      ? parsed
      : { scripts: {} }
  } catch {
    return { scripts: {} }
  }
}

/**
 * Write the library index.
 * @param {string} dir - the scripts directory.
 * @param {object} index - the whole index.
 * @returns {void}
 */
function writeIndex(dir, index) {
  writeFileSync(join(dir, INDEX_FILE), `${JSON.stringify(index, null, 2)}\n`, 'utf8')
}

/**
 * List the scripts in a directory, without executing any of them.
 *
 * Two sources are merged: the file listing, which is the truth about what exists, and the index,
 * which remembers what each script said it was. A file newer than its index entry is reported as
 * `stale` rather than silently described by an old description — an edited script whose cached
 * summary no longer matches is exactly the kind of confident wrongness worth one boolean.
 *
 * @param {string} dir - the scripts directory.
 * @returns {{dir: string, exists: boolean, scripts: object[]}} the library.
 */
export function listScripts(dir) {
  const root = resolve(dir)
  if (!existsSync(root)) return { dir: root, exists: false, scripts: [] }
  const index = readIndex(root)
  const rows = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isFile()) continue
    if (!entry.name.endsWith('.mjs')) continue
    if (entry.name.startsWith('.')) continue
    const name = entry.name.slice(0, -'.mjs'.length)
    const path = join(root, entry.name)
    const stats = statSync(path)
    const cached = index.scripts[name]
    rows.push({
      name,
      path,
      bytes: stats.size,
      modified: new Date(stats.mtimeMs).toISOString(),
      description: cached?.description ?? null,
      args: cached?.args ?? null,
      indexed: cached !== undefined,
      stale: cached !== undefined && Math.abs((cached.mtimeMs ?? 0) - stats.mtimeMs) > 1,
      savedAt: cached?.savedAt ?? null,
    })
  }
  rows.sort((left, right) => left.name.localeCompare(right.name))
  return { dir: root, exists: true, scripts: rows }
}

/**
 * Read one script's source, and the metadata its module exports.
 *
 * Reading `meta` means importing the file, which runs its top level. That is stated in the guide
 * rather than hidden: a script whose top level does work will do it when read. The source is what
 * the caller actually asked for, and it comes from the file directly.
 *
 * @param {string} dir - the scripts directory.
 * @param {string} name - the script name.
 * @returns {{name: string, path: string, source: string, bytes: number, modified: string, meta: object|null}} the script.
 * @throws {ScriptError} when it does not exist.
 */
export function readScript(dir, name) {
  const root = resolve(dir)
  const file = resolve(root, `${checkScriptName(name)}.mjs`)
  if (!existsSync(file)) {
    const available = listScripts(root).scripts.map((script) => script.name)
    throw new ScriptError(
      `没有脚本 ${name}（目录 ${root}）${available.length > 0 ? `。可用：${available.join(', ')}` : '，而且这个目录里还没有任何脚本。'}`,
    )
  }
  const stats = statSync(file)
  const source = readFileSync(file, 'utf8')
  return {
    name,
    path: file,
    source,
    bytes: stats.size,
    modified: new Date(stats.mtimeMs).toISOString(),
    meta: readMetaFromSource(source),
  }
}

/**
 * Pull the `meta` export out of a script's source, without executing it.
 *
 * The cheapest honest answer: the meta block is read with a regular expression rather than by
 * importing the module, because importing runs the script. What it finds is a plain object literal
 * written as JSON. When the block is absent or is a computed expression the answer is null — the
 * caller still has the source, and `list` still has the index.
 *
 * @param {string} source - the script's source text.
 * @returns {object|null} the parsed meta, or null.
 */
export function readMetaFromSource(source) {
  const marker = /export\s+const\s+meta\s*=\s*/.exec(source)
  if (marker === null) return null
  const start = source.indexOf('{', marker.index + marker[0].length)
  if (start < 0) return null

  /*
   * A small object-literal walker, because the obvious version is wrong in a way that matters.
   *
   * Rewriting the text with regular expressions after slicing the braces corrupts string values: a
   * description containing `{action:"dpi"}` looks exactly like a bare key followed by a colon, so a
   * "quote the keys" pass quotes it inside the string and the whole meta block becomes unparseable —
   * which shows up as a script with no description rather than as an error. So the quoting and the
   * trailing-comma removal happen *while* walking, when it is known whether a character is inside a
   * string, and inside an object or an array.
   */
  const stack = []
  let quote = null
  let expectKey = false
  let out = ''

  for (let index = start; index < source.length; index += 1) {
    const character = source[index]

    if (quote !== null) {
      if (character === '\\') {
        const next = source[index + 1] ?? ''
        out += quote === "'" && next === "'" ? "'" : `\\${next}`
        index += 1
        continue
      }
      if (character === quote) {
        quote = null
        out += '"'
        continue
      }
      // A double quote inside a single-quoted string has to be escaped on the way into JSON.
      out += quote === "'" && character === '"' ? '\\"' : character
      continue
    }

    if (character === '"' || character === "'") {
      quote = character
      expectKey = false
      out += '"'
      continue
    }
    if (character === '{') {
      stack.push('{')
      expectKey = true
      out += character
      continue
    }
    if (character === '[') {
      stack.push('[')
      expectKey = false
      out += character
      continue
    }
    if (character === '}' || character === ']') {
      out = out.replace(/,\s*$/, '')
      stack.pop()
      out += character
      if (stack.length === 0) break
      continue
    }
    if (character === ',') {
      expectKey = stack[stack.length - 1] === '{'
      out += character
      continue
    }
    if (character === ':') {
      expectKey = false
      out += character
      continue
    }
    if (expectKey && /[A-Za-z_$]/.test(character)) {
      let name = ''
      let cursor = index
      while (cursor < source.length && /[\w$]/.test(source[cursor])) {
        name += source[cursor]
        cursor += 1
      }
      out += `"${name}"`
      index = cursor - 1
      expectKey = false
      continue
    }
    out += character
  }

  if (quote !== null || stack.length !== 0) return null
  try {
    return JSON.parse(out)
  } catch {
    return null
  }
}

/**
 * Save a script into the library, or replace the one with that name.
 *
 * The file is written first and the index second, so a crash between them leaves a script that
 * exists and is merely undescribed — never an index entry pointing at a file that is not there.
 *
 * @param {string} dir - the scripts directory.
 * @param {object} request - what to save.
 * @param {string} request.name - the name it will be run by.
 * @param {string} request.source - the module's source.
 * @param {string} [request.description] - one line about what it does.
 * @param {object} [request.args] - the arguments it expects, for the index and for the guide.
 * @returns {{name: string, path: string, bytes: number, modified: string, created: boolean, meta: object|null}} what was written.
 * @throws {ScriptError} when the name or the source is unusable.
 */
export function saveScript(dir, request) {
  const root = resolve(dir)
  const name = checkScriptName(request?.name)
  const source = typeof request?.source === 'string' ? request.source : ''
  if (source.trim() === '') throw new ScriptError('脚本内容是空的：source 需要一段 JavaScript 模块源码。')
  if (Buffer.byteLength(source, 'utf8') > MAX_SOURCE_BYTES) {
    throw new ScriptError(`脚本超过 ${Math.round(MAX_SOURCE_BYTES / 1024)} KB：这个体积的脚本不是"固化一个场景"，把公共部分拆成第二个脚本或直接调用工具。`)
  }
  if (!/export\s+default/.test(source)) {
    throw new ScriptError('脚本必须 `export default` 一个 async 函数：运行时只认默认导出，没有它就无法调用。')
  }

  mkdirSync(root, { recursive: true })
  const file = join(root, `${name}.mjs`)
  const created = !existsSync(file)
  writeFileSync(file, source.endsWith('\n') ? source : `${source}\n`, 'utf8')
  const stats = statSync(file)

  const meta = readMetaFromSource(source)
  const index = readIndex(root)
  index.scripts[name] = {
    description: request?.description ?? meta?.description ?? null,
    args: request?.args ?? meta?.args ?? null,
    savedAt: new Date().toISOString(),
    bytes: stats.size,
    mtimeMs: stats.mtimeMs,
  }
  writeIndex(root, index)

  return { name, path: file, bytes: stats.size, modified: new Date(stats.mtimeMs).toISOString(), created, meta }
}

/**
 * A value a result can carry: JSON-safe, bounded, and never a surprise for the caller.
 *
 * A script's return value is arbitrary JavaScript — a Buffer, a circular structure, a function — and
 * the tool layer renders results as JSON. Rather than throw away the whole answer when one field is
 * awkward, the value is round-tripped and, when it cannot be, described.
 *
 * @param {unknown} value - what the script returned.
 * @returns {unknown} something JSON can carry.
 */
export function safeValue(value) {
  if (value === undefined) return null
  let text
  try {
    text = JSON.stringify(value)
  } catch (error) {
    return { unserialisable: error instanceof Error ? error.message : String(error) }
  }
  if (text === undefined) return null
  if (text.length <= RETURNED_LIMIT_CHARS) return JSON.parse(text)
  return { truncated: true, chars: text.length, preview: text.slice(0, RETURNED_LIMIT_CHARS) }
}

/** Truncate one string for the step record. */
function preview(value) {
  let text
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value)
  } catch {
    text = '[无法序列化]'
  }
  if (text === undefined || text === null) return null
  return text.length <= STEP_PREVIEW_CHARS ? text : `${text.slice(0, STEP_PREVIEW_CHARS)}…`
}

/**
 * Build the object every script is called with.
 *
 * Two ways in, deliberately. `call(tool, args)` is the exact surface the model uses, and it cannot
 * fall behind it. The namespaces are the same thing with the `computer_` prefix and the `action`
 * field taken out, generated from the same definitions, because `locate.click_image({…})` reads like
 * a script and `call('computer_locate', { action: 'click_image' })` reads like a protocol dump.
 *
 * @param {object} request - the wiring.
 * @param {(tool: string, args: object) => Promise<object>} request.call - the dispatcher, already
 *   wrapped in the step budget and the deadline.
 * @param {object[]} request.definitions - the live tool definitions, for the namespaces.
 * @param {object} request.core - the pure modules a script may compute with.
 * @param {object} request.args - the arguments the caller passed.
 * @param {string} request.dir - the scripts directory.
 * @param {string} request.name - the script's name.
 * @param {(message: unknown) => void} request.log - the script's own log line.
 * @param {(ms: number) => Promise<void>} request.sleep - a wait that respects the deadline.
 * @param {number} request.deadline - when the run must stop, in epoch milliseconds.
 * @param {number} request.maxSteps - the step budget.
 * @param {() => number} request.stepCount - how many steps have run.
 * @returns {object} the argument object.
 */
function buildApi(request) {
  /** `computer_locate` becomes `locate`; the prefix is noise inside a script. */
  const shorthand = (tool) => tool.replace(/^computer_/, '')
  const api = {
    call: request.call,
    core: request.core,
    args: request.args ?? {},
    log: request.log,
    sleep: request.sleep,
    now: () => Date.now(),
    dir: request.dir,
    name: request.name,
    deadline: request.deadline,
    steps: { used: request.stepCount, max: request.maxSteps },
  }

  for (const definition of request.definitions) {
    const namespace = shorthand(definition.name)
    // The script tool is reachable as `call` but not as a namespace: a script that runs scripts is a
    // way to lose the step budget and the deadline, and a scenario that needs another scenario can
    // call it explicitly and accept that.
    if (namespace === 'script') continue
    const actions = definition.parameters.properties.action.enum
    api[namespace] = {}
    for (const action of actions) {
      api[namespace][action] = (args = {}) => request.call(definition.name, { ...args, action })
    }
  }
  return api
}

/**
 * Run a script: by name from the library, or from source handed in directly.
 *
 * The result is a record, not a verdict. `ok` says whether the script ran to the end; `steps` says
 * what it did, with the arguments and a preview of each result; `returned` is whatever it returned.
 * A failure returns the same record with `error` filled in, because the interesting question after a
 * failed script is how far it got — and an exception thrown out of here would lose that.
 *
 * @param {object} request - the run.
 * @param {string} request.dir - the scripts directory.
 * @param {string} [request.name] - a script from the library. One of name or source is required.
 * @param {string} [request.source] - source to run without saving.
 * @param {object} [request.args] - what the script sees as `args`.
 * @param {(tool: string, args: object) => Promise<object>} request.call - the tool dispatcher.
 * @param {object[]} [request.definitions] - the live tool definitions, for the namespaces.
 * @param {object} [request.core] - the pure modules to hand the script.
 * @param {number} [request.timeoutMs] - how long the whole run may take.
 * @param {number} [request.maxSteps] - how many calls it may make.
 * @param {string} [request.cwd] - the working directory reported to the script.
 * @returns {Promise<object>} the record of the run.
 * @throws {ScriptError} when neither a name nor a source was given, or the named script is missing.
 */
export async function runScript(request) {
  const root = resolve(request.dir ?? DEFAULT_SCRIPTS_DIR)
  const started = Date.now()
  const timeoutMs = Number.isFinite(request.timeoutMs) && request.timeoutMs > 0 ? request.timeoutMs : SCRIPT_LIMITS.timeoutMs
  const maxSteps = Number.isFinite(request.maxSteps) && request.maxSteps > 0 ? Math.min(request.maxSteps, 2000) : SCRIPT_LIMITS.maxSteps
  const deadline = started + timeoutMs

  let file
  let inline = false
  let name
  if (typeof request.source === 'string' && request.source.trim() !== '') {
    if (!/export\s+default/.test(request.source)) {
      throw new ScriptError('直接运行的 source 也必须 `export default` 一个 async 函数。')
    }
    mkdirSync(root, { recursive: true })
    name = typeof request.name === 'string' && request.name.trim() !== '' ? checkScriptName(request.name) : 'inline'
    file = join(root, `.inline-${randomUUID()}.mjs`)
    writeFileSync(file, request.source, 'utf8')
    inline = true
  } else {
    name = checkScriptName(request.name)
    file = join(root, `${name}.mjs`)
    if (!existsSync(file)) {
      const available = listScripts(root).scripts.map((script) => script.name)
      throw new ScriptError(
        `没有脚本 ${name}（目录 ${root}）${available.length > 0 ? `。可用：${available.join(', ')}` : '，而且这个目录里还没有任何脚本。'}`,
      )
    }
  }

  const steps = []
  const logs = []
  let budgetExceeded = null

  /** The dispatcher a script sees: budget, deadline, and one record per call. */
  const known = Array.isArray(request.definitions) ? request.definitions : []
  const call = async (tool, args = {}) => {
    if (typeof tool !== 'string' || tool === '') throw new ScriptError('call 需要工具名，例如 call("computer_mouse", { action: "click", x, y })。')
    // Validated against the definitions the runtime was handed, so a typo fails here rather than at
    // whatever the injected dispatcher happens to do with an unknown name. A shorthand is accepted
    // (`"mouse"`), and a run with no definitions at all cannot check — it says so by not checking.
    const definition = known.find((entry) => entry.name === tool || entry.name === `computer_${tool}`) ?? null
    if (known.length > 0 && definition === null) {
      throw new ScriptError(
        `脚本调用了不存在的工具 ${JSON.stringify(tool)}。可用：${known.map((entry) => entry.name.replace(/^computer_/, '')).join(', ')}。`,
      )
    }
    if (tool === 'computer_script' || definition?.name === 'computer_script') {
      throw new ScriptError('脚本不能再调用 computer_script：那会让步数与超时失去意义。需要复用就直接 call 它依赖的那些工具。')
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      budgetExceeded = { kind: 'timeout', message: `脚本超过 ${timeoutMs} ms 仍未结束，在第 ${steps.length + 1} 步被停住。` }
      throw new ScriptError(budgetExceeded.message)
    }
    if (steps.length >= maxSteps) {
      budgetExceeded = { kind: 'steps', message: `脚本超过 ${maxSteps} 步，在第 ${steps.length + 1} 步被停住。把长流程拆成两个脚本，或调高 maxSteps。` }
      throw new ScriptError(budgetExceeded.message)
    }

    const index = steps.length + 1
    const stepStarted = Date.now()
    try {
      const result = await request.call(tool, args)
      steps.push({
        n: index,
        tool,
        action: typeof args?.action === 'string' ? args.action : null,
        args: preview(args),
        ms: Date.now() - stepStarted,
        ok: true,
        result: preview(result),
      })
      return result
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      steps.push({ n: index, tool, action: typeof args?.action === 'string' ? args.action : null, args: preview(args), ms: Date.now() - stepStarted, ok: false, error: message })
      throw error
    }
  }

  const sleep = async (ms) => {
    const wait = Math.max(0, Math.min(Number(ms) || 0, deadline - Date.now()))
    if (wait <= 0 && Number(ms) > 0) {
      budgetExceeded = { kind: 'timeout', message: `脚本等待 ${ms} ms 时已经超过 ${timeoutMs} ms 的总时限。` }
      throw new ScriptError(budgetExceeded.message)
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, wait))
  }

  const api = buildApi({
    call,
    definitions: Array.isArray(request.definitions) ? request.definitions : [],
    core: request.core ?? {},
    args: request.args ?? {},
    dir: root,
    name,
    log: (message) => logs.push(typeof message === 'string' ? message : preview(message)),
    sleep,
    deadline,
    maxSteps,
    stepCount: () => steps.length,
  })

  let returned = null
  let meta = null
  let error = null
  try {
    // The query carries the file's timestamp so an edited script is a different module. Node caches
    // by URL, and a caller who fixed a bug and re-ran would otherwise get the old code and the old
    // failure — the most confusing thing a scripting facility can do.
    const stamp = statSync(file).mtimeMs
    const module = await import(`${pathToFileURL(file).href}?v=${stamp}`)
    meta = module.meta ?? null
    if (typeof module.default !== 'function') {
      throw new ScriptError('脚本模块没有 default 导出的函数：运行时只调用默认导出。')
    }
    returned = safeValue(await module.default(api))
  } catch (caught) {
    const message = caught instanceof Error ? caught.message : String(caught)
    error = {
      kind: budgetExceeded?.kind ?? (caught instanceof ScriptError ? 'script' : 'threw'),
      message,
      stack: caught instanceof Error && typeof caught.stack === 'string' ? caught.stack.split('\n').slice(0, 6).join('\n') : null,
    }
  } finally {
    if (inline) {
      try {
        rmSync(file, { force: true })
      } catch {
        // A leftover scratch file is not worth failing a completed run over; it is dot-prefixed and
        // ignored by the listing either way.
      }
    }
  }

  return {
    ok: error === null,
    script: { name, path: inline ? null : file, inline, meta },
    args: request.args ?? {},
    cwd: request.cwd ?? process.cwd(),
    steps,
    stepCount: steps.length,
    logs,
    returned,
    limits: { timeoutMs, maxSteps },
    error,
    elapsedMs: Date.now() - started,
  }
}

/**
 * Every `.mjs` file a directory holds, as names. Cheap, and used by messages that list the choices.
 * @param {string} dir - the scripts directory.
 * @returns {string[]} the names.
 */
export function scriptNames(dir) {
  return listScripts(dir)
    .scripts
    .map((script) => script.name)
    .filter((name) => !name.startsWith('.'))
}

/** Re-exported so a caller can build a run without importing the home layout twice. */
export { sharedPath }

/** The names a script file may not take, because they are the library's own. */
export const RESERVED_NAMES = Object.freeze(['index'])
