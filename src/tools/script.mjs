/**
 * `computer_script` — the place scenarios are kept, and the thing that runs them.
 *
 * The plugin has no routines, and this tool does not add any: it adds a library and an executor. A
 * scenario that took ten calls and three corrections to get right can be written down once, saved
 * under a name, and run again by that name — which is what "solidify this" has to mean in a plugin
 * whose whole design says the sequencing belongs to the caller.
 *
 * @module computer-use/tools/script
 */
import { CWD_PROPERTY, defineFamilyTool } from './shared.mjs'

export const SCRIPT_TOOL_NAME = 'computer_script'

/** Every action this family exposes, in dispatch order. */
export const SCRIPT_ACTIONS = ['list', 'read', 'save', 'run', 'guide']

export function createScriptTool(actions) {
  return defineFamilyTool({
    name: SCRIPT_TOOL_NAME,
    actions: SCRIPT_ACTIONS,
    extraProperties: {
      name: {
        type: 'string',
        description:
          'read / save / run: the script\'s name in the library — one path segment, letters, digits, dot, dash or underscore. run takes source instead when the script is not worth saving yet.',
      },
      source: {
        type: 'string',
        description:
          'save / run: the module source. It must `export default` an async function, which receives the API as its only argument.',
      },
      dir: {
        type: 'string',
        description:
          'list / read / save / run: the library directory. Defaults to the configured one under the shared plugin home; name another to keep a scenario beside the project it drives.',
      },
      timeoutMs: {
        type: 'number',
        description: 'run: how long the whole script may take, in milliseconds. Default from configuration (300000).',
      },
      maxSteps: {
        type: 'number',
        description: 'run: how many tool calls the script may make before it is stopped. Default from configuration (200).',
      },
      cwd: CWD_PROPERTY,
    },
    handlers: actions,
  })
}
