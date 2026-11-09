/**
 * The invariants of the model-facing surface.
 *
 * These tests exist because the surface is a budget: every sentence in a tool schema is paid for on
 * every turn, and the detail that does not fit there has to stay reachable. What is worth guarding is
 * therefore not "does it work" but:
 *
 *   - the registry and the registered tools describe the same thing, in both directions;
 *   - no sentence is paid for twice inside one schema;
 *   - every action is named in the text that describes the enum;
 *   - the resident surface stays inside a byte budget, so prose growth fails loudly;
 *   - `computer_guide` can answer for every tool and every action, and refuses the rest usefully;
 *   - the rules and the recipes only cite actions that exist.
 *
 * @module computer-use/test/surface
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeConfig } from '../index.mjs'
import { TOOL_NAMES, toolDefinitions } from '../src/tools/index.mjs'
import { REGISTRY, TOOL_ORDER, lookupAction, lookupTool } from '../src/tools/registry.mjs'
import { GLOBAL_RULES, PLAYBOOKS } from '../src/tools/playbook.mjs'

const logger = { info() {}, warn() {}, error() {}, debug() {} }
const definitions = toolDefinitions(normalizeConfig({}), logger)
const byName = new Map(definitions.map((definition) => [definition.name, definition]))

/** Every `tool {action:"name"` reference in a piece of prose, as [tool, action] pairs. */
function references(text) {
  return [...text.matchAll(/([a-z_]+) \{action:"([a-z_]+)"/g)]
    .filter((match) => lookupTool(match[1]) !== undefined)
    .map((match) => [match[1], match[2]])
}

/** Every action named anywhere in a piece of prose, however the tool was referred to. */
function namedActions(text) {
  return [...text.matchAll(/\{action:"([a-z_]+)"/g)].map((match) => match[1])
}

/** Every action name that exists somewhere on the surface. */
const ALL_ACTIONS = new Set(Object.values(REGISTRY).flatMap((entry) => Object.keys(entry.actions)))

test('the registry and the registered surface describe the same thing', () => {
  assert.deepEqual(TOOL_NAMES, TOOL_ORDER)
  assert.deepEqual(
    definitions.map((definition) => definition.name),
    TOOL_ORDER,
    'the registered order should be the order the guide presents',
  )

  for (const definition of definitions) {
    const entry = lookupTool(definition.name)
    assert.ok(entry, `${definition.name} must have a registry entry`)
    const declared = definition.parameters.properties.action.enum
    assert.deepEqual(
      Object.keys(entry.actions).sort(),
      [...declared].sort(),
      `${definition.name}: the registry and the schema must list the same actions`,
    )
  }

  for (const name of Object.keys(REGISTRY)) {
    assert.ok(byName.has(name), `${name} is documented but not registered`)
  }
})

test('no sentence is paid for twice inside one schema', () => {
  for (const definition of definitions) {
    const description = definition.description
    const actionDescription = definition.parameters.properties.action.description
    assert.ok(actionDescription.length > 0, `${definition.name} must explain its actions`)
    for (const line of actionDescription.split('\n')) {
      assert.ok(!description.includes(line), `${definition.name}: the action help is repeated word for word`)
    }
  }
})

test('every action is named in the text that describes the enum, and every risk is reachable', () => {
  for (const definition of definitions) {
    const description = definition.parameters.properties.action.description
    const entry = lookupTool(definition.name)
    for (const action of definition.parameters.properties.action.enum) {
      assert.ok(description.includes(action), `${definition.name}.${action} is in the enum but not explained`)
      const actionEntry = entry.actions[action]
      assert.ok(actionEntry.summary.length > 20, `${definition.name}.${action} needs a real summary`)
      assert.ok(actionEntry.returns.length > 10, `${definition.name}.${action} must say what it returns`)
      assert.ok(actionEntry.cost.length > 3, `${definition.name}.${action} must say what it costs`)
      assert.ok(actionEntry.gotchas.length > 0, `${definition.name}.${action} must name at least one pitfall`)
    }
  }
})

test('the resident surface stays inside its budget', () => {
  let bytes = 0
  for (const definition of definitions) {
    bytes += Buffer.byteLength(
      JSON.stringify({ name: definition.name, description: definition.description, parameters: definition.parameters }),
      'utf8',
    )
    for (const line of definition.parameters.properties.action.description.split('\n')) {
      assert.ok(line.length <= 300, `${definition.name}: an action line of ${line.length} chars is too long to be resident`)
    }
  }
  // Measured on 2026-10-04: 18.1 KB across seven tools and twenty-five actions, with the per-action
  // detail moved into computer_guide. Measured again on 2026-10-05: 24.5 KB across eight tools and
  // thirty actions, the growth being computer_tray's five actions. That is a decision and it was made
  // deliberately — the tray is the one place where nothing else in this plugin can reach, so its
  // actions have to be resident to be chosen at all. Its prose was cut twice before the cap moved, and
  // the cap stays close: adding resident prose should be a decision, not a drift.
  //
  // Raised again on 2026-10-05, by 1.8 KB to 26.8 KB: computer_locate gained picture matching
  // (image, click_image) and computer_screen.structure gained its "templates" argument. What is
  // resident here is a choice about where the detail lives, and this time there was nowhere to move
  // it to: a family tool's argument descriptions ARE its argument reference in computer_guide, which
  // is generated from the live schema rather than kept in a second copy. The argument prose was cut
  // to its shortest honest form before the cap moved.
  //
  // Measured a third time on 2026-10-05: 27 673 B — three query filters on structure (needles,
  // objects, appearance) and one evidence flag on the two picture actions (context). Same reasoning
  // as above; the cap moved to 28 000.
  //
  // Measured a fourth time, 30 402 B: a ninth tool. computer_script is five actions and six
  // arguments, and it is the one tool whose arguments cannot be pushed into computer_guide instead,
  // because a script is *written* by the caller — `run {source}` and `save {name, source}` are the
  // interface to an authoring workflow, and an author cannot stop mid-sentence to fetch a reference.
  // Its argument count was cut from eight to six before the cap moved: the description and the
  // expected arguments now come from the script file's own `meta`, which is the only copy that can be
  // right. What still bounds the shape of this surface is the two tests above — a 300-character
  // ceiling on every action line, and no sentence repeated between a tool's description and its
  // action list.
  // Measured a fifth time on 2026-10-05: 32 443 B — computer_mouse gained scroll_to, the first
  // action in this plugin whose loop lives inside the action instead of in the caller. Its eleven
  // arguments are what make that loop honest (what to look for and whether a line must match whole,
  // which rectangle to watch, how far one step goes, when the rectangle counts as unmoving, and which
  // recogniser reads the frames), and a family tool's argument descriptions ARE its argument reference
  // in computer_guide, which is generated from this schema rather than kept in a second copy — so
  // there is nowhere to move them to. The prose was cut to its shortest honest form first, the same
  // way as every time before this one. The cap moved to 32 500.
  //
  // Measured a sixth time on 2026-10-14: 34 586 B — a tenth tool, computer_ocr_read, one action and
  // five arguments. It exists because the recogniser could only ever be pointed at the screen: a
  // capture the caller had saved, a crop, or an image that arrived from anywhere else had no way in,
  // and its "region" argument is what makes a small crop legible, since the shared engine reads the
  // whole file it is given and ignores any scale. The prose was cut twice before the cap moved — the
  // tool description, three argument descriptions and the "needs" line — and the cap moved to 34 800.
  assert.ok(bytes < 34_800, `the model-facing surface grew to ${bytes} bytes`)
  const guide = byName.get('computer_guide')
  assert.ok(
    Buffer.byteLength(JSON.stringify(guide.parameters), 'utf8') < 3_000,
    'the guide itself must stay cheap, or the detail it carries is not on demand',
  )
})

test('computer_guide answers for every tool and every action', async () => {
  const guide = byName.get('computer_guide')
  const context = { cwd: process.cwd() }

  const overview = await guide.execute({ action: 'overview' }, context)
  for (const definition of definitions) {
    assert.ok(overview.text.includes(definition.name), `overview should cover ${definition.name}`)
    for (const action of definition.parameters.properties.action.enum) {
      assert.ok(overview.text.includes(action), `overview should list ${definition.name}.${action}`)
    }
  }

  for (const definition of definitions) {
    const entry = lookupTool(definition.name)
    const detail = await guide.execute({ action: 'tool', tool: definition.name }, context)
    assert.ok(detail.text.includes(entry.purpose), `${definition.name}: the tool page should lead with its purpose`)
    for (const action of definition.parameters.properties.action.enum) {
      const entryForAction = lookupAction(definition.name, action)
      assert.ok(detail.text.includes(entryForAction.returns), `${definition.name}.${action}: the return shape belongs here`)

      const single = await guide.execute({ action: 'action', tool: definition.name, name: action }, context)
      assert.ok(single.text.includes(entryForAction.summary), `${definition.name}.${action}: the action page leads with its summary`)
      for (const gotcha of entryForAction.gotchas) {
        assert.ok(single.text.includes(gotcha), `${definition.name}.${action}: every pitfall must be readable somewhere`)
      }
      if (entryForAction.risk) {
        assert.ok(single.text.includes(entryForAction.risk), `${definition.name}.${action}: the risk must be readable`)
      }
    }
  }
})

test('computer_guide refuses unknown names with the legal ones', async () => {
  const guide = byName.get('computer_guide')
  const context = { cwd: process.cwd() }
  await assert.rejects(() => guide.execute({ action: 'tool' }, context), /需要 "tool"/)
  await assert.rejects(() => guide.execute({ action: 'tool', tool: 'computer_nope' }, context), /未知的工具/)
  await assert.rejects(() => guide.execute({ action: 'action', tool: 'computer_mouse' }, context), /需要 "name"/)
  await assert.rejects(() => guide.execute({ action: 'action', tool: 'computer_mouse', name: 'nope' }, context), /没有动作/)
  await assert.rejects(() => guide.execute({ action: 'playbook', job: 'nope' }, context), /unknown job/)
})

test('the rules and the recipes only cite actions that exist', () => {
  const check = (text, where) => {
    for (const action of namedActions(text)) {
      assert.ok(ALL_ACTIONS.has(action), `${where} cites action "${action}", which does not exist`)
    }
    for (const [tool, action] of references(text)) {
      assert.ok(lookupAction(tool, action), `${where} cites ${tool}.${action}, which does not exist`)
    }
  }

  let rules = 0
  for (const [group, items] of Object.entries(GLOBAL_RULES)) {
    for (const item of items) {
      check(item, `rule in ${group}`)
      rules += 1
    }
  }
  assert.ok(rules >= 40, `the rules should be thorough: only ${rules} written`)

  for (const [id, recipe] of Object.entries(PLAYBOOKS)) {
    assert.ok(recipe.steps.length >= 3, `${id} should describe a sequence, not a step`)
    assert.ok(recipe.pitfalls.length >= 1, `${id} should say what goes wrong`)
    for (const step of [...recipe.steps, ...recipe.pitfalls, recipe.when, recipe.goal]) {
      check(step, `playbook ${id}`)
    }
  }
})

test('every playbook is reachable from the guide', async () => {
  const guide = byName.get('computer_guide')
  const context = { cwd: process.cwd() }
  const list = await guide.execute({ action: 'playbook' }, context)
  for (const id of Object.keys(PLAYBOOKS)) {
    assert.ok(list.text.includes(id), `the recipe list should offer ${id}`)
    const one = await guide.execute({ action: 'playbook', job: id }, context)
    assert.ok(one.text.includes(PLAYBOOKS[id].title), `${id} should render its own title`)
  }
})
