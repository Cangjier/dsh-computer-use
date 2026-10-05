/**
 * The authoring reference for `computer_script`, rendered from the live surface on demand.
 *
 * This is the answer to "how do I write one of these", and it is generated rather than written down
 * twice for the same reason the rest of the plugin is: the API table comes from the registered tool
 * definitions and the required arguments come from the registry, so a guide that describes an action
 * which no longer exists — or misses one that does — cannot be produced at all.
 *
 * The prose is a list of lines rather than a few long strings: the worked example is JavaScript that
 * itself contains template literals, and every attempt to hold that inside another string literal
 * ends in escaping that nobody can read.
 *
 * @module computer-use/tools/script-guide
 */
import { lookupAction, lookupTool } from './registry.mjs'

/** The tool a script must not reach for, and why. Named once, used by the guide and the runtime. */
export const RECURSION_NOTE =
  'A script cannot call computer_script, and `script` is not one of the namespaces: a script that runs scripts would spend someone else\'s step budget and someone else\'s deadline. A scenario that needs another scenario calls it with `await call("computer_script", { action: "run", name: "…" })` — explicitly, and only in a script you have already read.'

/** The worked example, one source line per array entry. */
const EXAMPLE_LINES = [
  'export const meta = {',
  '  description: "点掉保存按钮，并确认窗口还在前台",',
  '  args: { window: "标题片段", template: "模板图路径" },',
  '}',
  '',
  'export default async function ({ call, locate, window, log, args }) {',
  '  const found = await window.find({ title: args.window })',
  '  if (found.window === null) throw new Error("找不到窗口 " + args.window)',
  '',
  '  const hit = await locate.click_image({ template: args.template, handle: found.window.handle, context: true })',
  '  if (!hit.clicked) throw new Error(hit.reason)',
  '',
  '  const words = hit.target.nearbyText.map((entry) => entry.text)',
  '  log("点了 " + hit.target.x + "," + hit.target.y + "，框里的字：" + JSON.stringify(words))',
  '',
  '  const after = await call("computer_window", { action: "foreground" })',
  '  return { at: hit.target, front: after.title, score: hit.target.score }',
  '}',
]

/** The four calls that make up the library workflow. */
const WORKFLOW_LINES = [
  '```jsonc',
  '{ "action": "list" }',
  '{ "action": "read",  "name": "save-my-work" }                                       // read one back',
  '{ "action": "save",  "name": "save-my-work", "source": "…", "description": "…" }',
  '{ "action": "run",   "name": "save-my-work", "args": { "window": "记事本" } }',
  '{ "action": "run",   "source": "export default async ({ log }) => log(\\"hi\\")" }   // try before saving',
  '```',
]

/**
 * One line per action of the surface a script can reach.
 * @param {object[]} definitions - the live tool definitions.
 * @returns {string[]} markdown lines.
 */
function apiTable(definitions) {
  const lines = ['| namespace | actions, with their required arguments |', '| --- | --- |']
  for (const definition of definitions) {
    const namespace = definition.name.replace(/^computer_/, '')
    if (namespace === 'script') continue
    const actions = []
    for (const action of definition.parameters.properties.action.enum) {
      const required = lookupAction(definition.name, action)?.required ?? []
      actions.push(`\`${action}\`${required.length > 0 ? `(${required.join(', ')})` : ''}`)
    }
    const entry = lookupTool(definition.name)
    lines.push(`| \`${namespace}.*\` — \`call("${definition.name}", …)\` | ${actions.join(' ')}${entry === undefined ? '' : `. ${entry.purpose.split('.')[0]}.`} |`)
  }
  return lines
}

/**
 * Render the whole authoring reference.
 *
 * @param {object} request - the render.
 * @param {object[]} request.definitions - the live tool definitions.
 * @param {string} request.dir - the scripts directory in force.
 * @param {{timeoutMs: number, maxSteps: number}} request.limits - the limits in force.
 * @param {object[]} [request.scripts] - what the library already holds, for the "look first" line.
 * @param {object} [request.core] - the pure modules a script is handed.
 * @returns {string} the markdown reference.
 */
export function renderScriptGuide(request) {
  const { definitions, dir, limits } = request
  const scripts = Array.isArray(request.scripts) ? request.scripts : []
  const coreNames = Object.keys(request.core ?? {})

  return [
    '# Writing a computer_script',
    '',
    'A script is a scenario you have already worked out, written down once so it can be run again. The plugin supplies no routines of its own — this is where routines go, and they are yours.',
    '',
    '## The file',
    '',
    'One `.mjs` file in the scripts directory, exporting `meta` (optional, for the library listing) and a **default async function**. Everything it may do arrives as the single argument; there are no globals.',
    '',
    '```js',
    ...EXAMPLE_LINES,
    '```',
    '',
    '## Where it goes, and how it is run',
    '',
    `The library is \`${dir}\`. A name is one path segment — \`save-my-work\`, not \`./save-my-work.mjs\` and not \`sub/dir/name\` — and that restriction is the only thing keeping \`run\` from being a general "execute this path" action. To run a file from somewhere else, pass \`dir\` explicitly and own that decision.`,
    '',
    ...WORKFLOW_LINES,
    '',
    'An edited script is a different module: the runtime stamps the file with its modification time before importing, so fixing a bug and running again runs the fixed code rather than the cached one.',
    '',
    '## The API',
    '',
    'Two ways to the same surface, and the second cannot fall behind the first:',
    '',
    '- `call(tool, args)` — exactly what the model calls: `await call("computer_mouse", { action: "click", x, y, handle })`. The tool name may be shortened (`"mouse"`).',
    '- namespaces — the same call with the prefix and the `action` field taken out: `await mouse.click({ x, y, handle })`, `await locate.find({ needle: "保存" })`, `await screen.structure({ handle })`.',
    '',
    ...apiTable(definitions),
    '',
    `Beside them the script is handed: \`args\` (whatever the caller passed to \`run\`), \`log(message)\` (collected and returned — use it instead of console), \`sleep(ms)\` (a wait that respects the deadline), \`now()\`, \`dir\`, \`name\`, \`deadline\`, \`steps\` (\`{used, max}\`, read at any moment), and \`core\` — the plugin's own modules${coreNames.length > 0 ? `: ${coreNames.join(', ')}` : ''}.`,
    '',
    'Of those, `match`, `png`, `space` and `vision` are pure: they compute over images and coordinates and touch nothing. `automation` is not — it is the layer the tools are built on, and calling it directly means **one process spawn per action instead of four to six, and no guards**: no arrival check, no foreground check, no ownership check. A click through it always "succeeds". It exists for the script whose budget is measured in milliseconds (the tools cost about a second per click on a busy machine, the device transports about a tenth of that), and it is a decision to be made deliberately, with the guide\'s pitfalls for the equivalent tool action read first.',
    '',
    'Anything else a script needs it imports itself, with a normal `import` — the file is an ordinary ES module.',
    '',
    '## The rules that make a script trustworthy',
    '',
    '1. **One call is one action.** A script sequences real steps; it does not get a faster path into the desktop than the tools have. There is no batch effect and no hidden retry.',
    '2. **Read what you get.** Every action returns what it observed — where the pointer arrived, which window was in front, which score a match got. A script that ignores those and returns `ok: true` is a script that cannot fail usefully.',
    '3. **Throw when a precondition is not met.** A failed call already throws; rethrow it, or throw your own. The run is reported as `ok: false` with the step that failed, and nothing after it runs. Do not carry on and hope.',
    `4. **The limits are enforced at every call**: ${limits.timeoutMs} ms in total and ${limits.maxSteps} steps by default, both overridable per run. They are checked in the dispatcher, so a script that only calls the API is stopped at the next boundary. A script that spins in its own loop cannot be interrupted — nothing here can stop arbitrary JavaScript once it is running.`,
    `5. **${RECURSION_NOTE}**`,
    '6. **Nothing is sandboxed.** A script runs in the plugin\'s own process with its privileges: it can read files, spawn processes and reach the network. The library directory is a naming rule, not a security boundary. Read a script before you run it, exactly as you would read a shell script — `read` exists for that.',
    '7. **Reading executes, unless you read the source.** `read` returns the source text without running it; `list` describes a script from the library index and never imports it. Importing a module runs its top level, so keep the top level to `meta` and a function.',
    '',
    '## What a run returns',
    '',
    '```jsonc',
    '{ "ok": true,',
    '  "script": { "name": "save-my-work", "path": "…", "inline": false, "meta": { } },',
    '  "args": { }, "cwd": "…",',
    '  "steps": [ { "n": 1, "tool": "computer_window", "action": "find", "args": "…", "ms": 42, "ok": true, "result": "…" } ],',
    '  "stepCount": 1, "logs": [ "…" ], "returned": { },',
    '  "limits": { "timeoutMs": 300000, "maxSteps": 200 }, "error": null, "elapsedMs": 91 }',
    '```',
    '',
    'Each step carries the arguments it was given and a bounded preview of what came back — enough to see which step did what without the run becoming a wall of text. `error.kind` is `threw` when the script or an action threw, `timeout` when the deadline stopped it, and `steps` when the budget did.',
    '',
    '## What makes a good script, and what does not',
    '',
    '- **Worth saving:** a sequence that took several tries to get right, whose steps and guards you would not want to rediscover — find the window, click the icon, wait for the dialog, confirm.',
    '- **Not worth saving:** one action. `click_text` is already one call; wrapping it in a script only adds a name to remember.',
    '- **Not worth saving either:** anything whose steps depend on what the screen showed last time. A script cannot see the screen it has not captured yet; keep the judgement inside the script, where it can branch on what it just read.',
    '- **Take the template with you.** A script that clicks an icon needs the icon file; put it beside the script or name it in `args` rather than assuming a path that only existed in one working directory.',
    '',
    '## Already in the library',
    '',
    scripts.length > 0
      ? scripts.map((script) => `- \`${script.name}\`${script.description !== null ? ` — ${script.description}` : ''}${script.stale ? ' (edited since it was saved)' : ''}`).join('\n')
      : 'Nothing yet. `list` shows what is there; `save` puts the first one in.',
    '',
  ].join('\n')
}
