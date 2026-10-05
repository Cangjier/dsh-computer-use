/**
 * The quit capability: matching the tray icon, looking for it when the picture is not enough, and
 * remembering what the looking found.
 *
 * Everything here runs against fakes — a fake screenshot that returns a picture built in memory, a
 * fake tray tool that reports an icon, fake clicks that record where they were aimed. That is the only
 * way to test the parts that matter: that the fast path clicks where the match is, that a miss sends
 * the call to the slow path instead of clicking anyway, that the slow path writes a template the next
 * fast path will use, and that a profile is written *before* the quit is triggered — because after it
 * the process may no longer exist.
 *
 * @module computer-use/test/quit
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createImage, crop, readPngFile, setPixel, writePngFile } from '../src/core/png.mjs'
import { matchTemplate } from '../src/core/match.mjs'
import {
  BUILT_IN_PROFILE,
  QUIT_PROFILE_FILE,
  QUIT_TEMPLATE_FILE,
  QuitError,
  loadQuitTemplate,
  quitApplicationViaTray,
  readQuitProfile,
  writeQuitProfile,
} from '../src/core/quit.mjs'

const PLUGIN_ROOT = join(import.meta.dirname, '..')
const SCRATCH = join(PLUGIN_ROOT, 'tmp', 'test-quit')

/** A scratch profile directory, emptied first. */
function profileDir() {
  rmSync(SCRATCH, { recursive: true, force: true })
  mkdirSync(SCRATCH, { recursive: true })
  return SCRATCH
}

/**
 * A picture with a distinctive mark on it, so a template taken from it matches at exactly one place.
 *
 * `seed` changes the mark's colours, which is what makes two of these *different* pictures: a template
 * cut from one must not match the other, and a test that used one pattern everywhere would pass while
 * proving nothing.
 *
 * @param {number} width - canvas width.
 * @param {number} height - canvas height.
 * @param {number} x - where the mark starts.
 * @param {number} y - where the mark starts.
 * @param {number} [seed] - which pattern to draw. Default 0.
 * @returns {object} the image.
 */
function withIcon(width, height, x, y, seed = 0) {
  const image = createImage(width, height, [40, 44, 52, 255])
  for (let row = 0; row < 10; row += 1) {
    for (let column = 0; column < 10; column += 1) {
      const lit = (row * (seed + 1) + column) % 3 === 0 || row === seed % 3 || column === 9
      const colour = lit
        ? [200 + ((seed * 17) % 56), 240 - ((seed * 11) % 60), 250 - ((seed * 23) % 80)]
        : [30 + ((seed * 29) % 90), 60 + ((seed * 13) % 70), 200 - ((seed * 31) % 90)]
      setPixel(image, x + column, y + row, [...colour, 255])
    }
  }
  return image
}

/**
 * A picture that is not the icon: deterministic noise, which no real mark correlates with.
 *
 * This is what "a template that does not match" has to look like. Two of the marks above drawn with
 * different seeds still share their edges, and a correlation of 0.95 between them would let a test pass
 * that proves nothing about looking for something that is not there. It doubles as "a window full of
 * text" for the checks that compare two captures: different everywhere, not different in one small
 * corner, which is the distinction a mean difference exists to make.
 *
 * @param {number} width - the picture's width.
 * @param {number} height - the picture's height.
 * @param {number} [seed] - which noise. Default 1.
 * @returns {object} the image.
 */
function noise(width, height, seed = 1) {
  let state = (seed * 2654435761) >>> 0
  const next = () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 4294967296
  }
  const image = createImage(width, height)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const value = Math.round(next() * 255)
      setPixel(image, x, y, [value, 255 - value, (value * 7) % 255, 255])
    }
  }
  return image
}

/**
 * The seams a test needs: a fake screen, fake input, a fake tray tool.
 *
 * The fake screenshot honours the requested region by cropping the picture it was handed and reporting
 * that region as the capture's origin — the same contract the real helper has, and the reason a test
 * can check the arithmetic that turns a match inside a region into a screen coordinate.
 *
 * @param {object} [options] - `{ tray, screens, invoke, menu }`.
 * @returns {object} `{ hooks, clicks, keys, captures }`.
 */
function fakes(options = {}) {
  const clicks = []
  const keys = []
  const captures = []
  const screens = [...(options.screens ?? [])]
  const hooks = {
    screenshot: async (path, request = {}) => {
      const full = screens.length > 1 ? screens.shift() : screens[0]
      if (full === undefined) throw new Error('no fake screen left')
      const region = request.region
      const image = region === undefined
        ? full
        : crop(full, {
          x: region.x,
          y: region.y,
          width: Math.min(region.width, full.width - region.x),
          height: Math.min(region.height, full.height - region.y),
        })
      captures.push({ path, request, width: image.width, height: image.height })
      mkdirSync(join(path, '..'), { recursive: true })
      writePngFile(path, image)
      return { path, x: region?.x ?? 0, y: region?.y ?? 0, width: image.width, height: image.height, ok: true }
    },
    virtualMouseInput: async (action, params) => {
      clicks.push({ action, ...params })
      return { ok: true, action }
    },
    virtualKeyboardInput: async (action, params) => {
      keys.push({ action, ...params })
      return { ok: true, action }
    },
    desktop: async (action, params, request = {}) => {
      if (action === 'space') {
        // The two readings the scale comes from: the same desktop, seen aware and unaware.
        return request.dpi === undefined
          ? { logicalWidth: 1173, logicalHeight: 596, awareness: 'unaware', space: 'logical' }
          : { logicalWidth: 1760, logicalHeight: 894, awareness: 'per-monitor', space: 'physical' }
      }
      return { ok: true }
    },
    findTrayIcon: async () => options.tray ?? { matches: [], searched: [], layout: null },
    invokeTrayMenuItem: async (request) => options.invoke === undefined
      ? { clicked: true, item: { text: request.item, x: 1545, y: 757 }, at: { x: 1545, y: 757 }, menuClosed: true, confirmation: null }
      : options.invoke,
    openTrayMenu: async () => options.menu ?? {
      opened: true,
      items: [{ text: '打开 DeepSeek Harness', x: 1544, y: 688 }, { text: '退出 DeepSeek Harness', x: 1545, y: 757 }],
    },
    dismissTray: async () => ({ closed: true }),
    readPointer: async () => ({ x: 10, y: 10 }),
    restorePointer: async () => ({ ok: true }),
    readPng: (path) => readPngFile(path),
    writePng: (path, image) => {
      writePngFile(path, image)
      return path
    },
  }
  return { hooks, clicks, keys, captures }
}

test('a profile round-trips, and a broken one is treated as nothing learned', () => {
  const dir = profileDir()
  try {
    assert.equal(readQuitProfile(dir), null, 'nothing learned yet is not an error')
    const path = writeQuitProfile(dir, { ...BUILT_IN_PROFILE, source: 'discovered', scale: 1.25 })
    assert.equal(existsSync(path), true)
    const read = readQuitProfile(dir)
    assert.equal(read.scale, 1.25)
    assert.equal(read.source, 'discovered')
    assert.equal(read.profilePath, path)

    writeFileSync(join(dir, QUIT_PROFILE_FILE), '{ not json', 'utf8')
    assert.equal(readQuitProfile(dir), null, 'an unreadable profile must not be trusted')
  } finally {
    rmSync(SCRATCH, { recursive: true, force: true })
  }
})

test('a learned template wins over the caller default, and a missing file means no picture', () => {
  const dir = profileDir()
  try {
    const learned = withIcon(20, 20, 4, 4)
    writePngFile(join(dir, QUIT_TEMPLATE_FILE), learned)
    const profile = { ...BUILT_IN_PROFILE, template: QUIT_TEMPLATE_FILE }
    const loaded = loadQuitTemplate(profile, dir)
    assert.notEqual(loaded.image, null)
    assert.equal(loaded.image.width, 20)

    const absent = loadQuitTemplate({ ...profile, template: 'nope.png' }, dir)
    assert.equal(absent.image, null)
    assert.match(absent.path, /nope\.png$/)

    assert.deepEqual(loadQuitTemplate({ ...profile, template: null }, dir), { image: null, path: null })
  } finally {
    rmSync(SCRATCH, { recursive: true, force: true })
  }
})

test('the fast way matches the picture and clicks where the match is', async () => {
  const dir = profileDir()
  try {
    // A screen with the icon at (100,60) inside the region, and a template cut from it.
    const screen = withIcon(400, 300, 100, 60)
    const template = crop(screen, { x: 100, y: 60, width: 10, height: 10 })
    const { hooks, clicks, keys } = fakes({ screens: [screen] })

    const result = await quitApplicationViaTray({
      dir,
      profile: { ...BUILT_IN_PROFILE, scale: 1, region: { x: 0, y: 0, width: 400, height: 300 }, chevron: { x: 380, y: 290 }, menuOffset: { x: 20, y: -30 }, confirm: { x: 200, y: 150 }, dialog: { x: 0, y: 0, width: 400, height: 300 } },
      template,
      hooks,
    })

    assert.equal(result.clicked, true)
    assert.equal(result.mode, 'matched')
    assert.ok(result.icon.score > 0.999, `score ` + result.icon.score)
    assert.deepEqual(result.icon.point, { x: 105, y: 65 }, 'the centre of the matched box, in physical pixels')
    // chevron, right-click, menu row, confirm: four clicks, in that order, with the menu row and the
    // confirmation at the offsets the profile carries.
    assert.deepEqual(clicks.map((click) => `${click.button ?? 'left'}@${click.x},${click.y}`), [
      'left@380,290',
      'right@105,65',
      'left@125,35',
      'left@200,150',
    ])
    assert.deepEqual(keys, [], 'the fast way needs no key presses')
  } finally {
    rmSync(SCRATCH, { recursive: true, force: true })
  }
})

test('a picture that does not match sends the call to the slow way, and nothing is clicked first', async () => {
  const dir = profileDir()
  try {
    const screen = withIcon(400, 300, 10, 10, 1)
    // The flyout as the slow way sees it: the icon at (145,85), inside the screen, so the capture the
    // template is cut from really contains it.
    const flyout = withIcon(400, 300, 145, 85, 4)
    const { hooks, clicks } = fakes({
      screens: [screen, screen, flyout],
      tray: {
        matches: [{ point: { x: 150, y: 90 }, box: { x: 145, y: 85, width: 10, height: 10 }, name: 'DeepSeek Harness', namedBy: 'menu' }],
        searched: [{ scope: 'overflow', candidates: 4, icons: [] }],
        layout: { screen: { x: 0, y: 0, width: 1760, height: 894 }, chevron: { point: { x: 1388, y: 864 } }, overflow: { x: 140, y: 80, width: 100, height: 100 } },
      },
      menu: { opened: true, items: [{ text: '退出 DeepSeek Harness', x: 170, y: 60 }] },
    })

    const result = await quitApplicationViaTray({
      dir,
      name: 'DeepSeek Harness',
      profile: { ...BUILT_IN_PROFILE, scale: 1, region: { x: 0, y: 0, width: 400, height: 300 }, chevron: { x: 380, y: 290 } },
      // Deliberately unlike anything on the fake screen: two of the marks above, drawn with different
      // seeds, still share their edges and correlate well above the floor — which would make this test
      // pass while proving nothing about looking for a picture that is not there.
      template: noise(12, 12, 5),
      hooks,
    })

    assert.equal(result.mode, 'discovered')
    // The fast path clicked only the chevron (twice: the retry) and never the icon, because the picture
    // was not there. The slow path's own click came through the tray tool, not through this core.
    const pointerClicks = clicks.filter((click) => click.action === 'click')
    assert.deepEqual(pointerClicks.map((click) => click.button), ['left', 'left'], 'only the chevron, twice')
    // And the pointer was parked away from the icon *before* the template was cut: Windows highlights the
    // tray icon under the pointer, and a template cut from a highlighted icon is a picture of a state the
    // icon is not usually in — measured on this machine, that template then failed to match the icon it
    // was cut from while the flyout was open and the icon in plain sight.
    const parked = clicks.find((click) => click.action === 'move')
    assert.notEqual(parked, undefined, 'before cutting the template, the pointer must move off the icon')
    // In pointer space, which is the physical chevron divided by the scale the discovery *measured*
    // (1.5004 here) rather than the placeholder the caller's profile carried.
    assert.ok(
      Math.abs(parked.x - Math.round(1388 / 1.5004)) <= 1 && Math.abs(parked.y - Math.round(864 / 1.5004)) <= 1,
      `parked on the chevron in pointer space, got ${parked.x},${parked.y}`,
    )
    assert.equal(result.learned.saved, true)
    assert.equal(existsSync(join(dir, QUIT_TEMPLATE_FILE)), true, 'the icon must be cut for next time')
    assert.equal(existsSync(join(dir, QUIT_PROFILE_FILE)), true, 'and a profile written before the quit')
    const learned = readQuitProfile(dir)
    assert.equal(learned.scale, 1.5004, 'the scale is re-measured from the OS, not guessed')
    assert.deepEqual(learned.menuOffset, { x: 20, y: -30 }, 'the menu row is measured, not assumed')
    assert.equal(learned.template, QUIT_TEMPLATE_FILE)
  } finally {
    rmSync(SCRATCH, { recursive: true, force: true })
  }
})

test('what the slow way learned is what the next fast way matches', async () => {
  const dir = profileDir()
  try {
    // The icon as the tray draws it, at the box the fake tray tool reports — and the second run's
    // screen has the same picture five pixels over, so "it matched where the icon now is" is a claim
    // the numbers can be checked against.
    const trayScreen = withIcon(400, 300, 145, 85, 7)
    const window = withIcon(400, 300, 150, 90, 7)
    const first = fakes({
      screens: [withIcon(400, 300, 10, 10, 1), withIcon(400, 300, 10, 10, 1), trayScreen],
      tray: {
        matches: [{ point: { x: 150, y: 90 }, box: { x: 145, y: 85, width: 10, height: 10 }, name: 'App', namedBy: 'menu' }],
        searched: [],
        layout: { screen: { x: 0, y: 0, width: 1760, height: 894 }, chevron: { point: { x: 1600, y: 860 } }, overflow: { x: 140, y: 80, width: 40, height: 40 } },
      },
    })
    await quitApplicationViaTray({
      dir,
      name: 'App',
      profile: { ...BUILT_IN_PROFILE, scale: 1, region: { x: 0, y: 0, width: 400, height: 300 }, chevron: { x: 380, y: 290 } },
      template: noise(12, 12, 7),   // matches nothing on the fake screen
      hooks: first.hooks,
    })
    assert.equal(existsSync(join(dir, QUIT_TEMPLATE_FILE)), true)

    // The second run has no caller template at all: the learned profile is all it has.
    const second = fakes({ screens: [window, window] })
    const result = await quitApplicationViaTray({ dir, name: 'App', hooks: second.hooks })
    assert.equal(result.mode, 'matched')
    assert.equal(result.icon.source, 'learned')
    assert.equal(result.clicked, true)
    assert.ok(Math.abs(result.icon.point.x - 155) <= 3 && Math.abs(result.icon.point.y - 95) <= 3, 'matched inside the learned region: ' + JSON.stringify(result.icon.point))
  } finally {
    rmSync(SCRATCH, { recursive: true, force: true })
  }
})

test('a dry run captures the dialog and cancels it, and never confirms', async () => {
  const dir = profileDir()
  try {
    const screen = withIcon(400, 300, 100, 60)
    const template = crop(screen, { x: 100, y: 60, width: 10, height: 10 })
    // The second screen stands in for the dialog; the third for what is behind it once it closes. They
    // are different pictures because the verification reads exactly that difference.
    const dialog = withIcon(400, 300, 10, 10, 3)
    const behind = noise(400, 300, 11)
    const { hooks, clicks, keys } = fakes({ screens: [screen, dialog, behind] })

    const result = await quitApplicationViaTray({
      dir,
      profile: { ...BUILT_IN_PROFILE, scale: 1, region: { x: 0, y: 0, width: 400, height: 300 }, chevron: { x: 380, y: 290 }, menuOffset: { x: 20, y: -30 }, confirm: { x: 200, y: 150 }, dialog: { x: 0, y: 0, width: 400, height: 300 } },
      template,
      dryRun: true,
      hooks,
    })

    assert.equal(result.clicked, false)
    assert.equal(result.dryRun, true)
    assert.equal(result.confirmAt.x, 200, 'the dry run reports where it would have clicked')
    assert.equal(clicks.length, 3, 'chevron, right-click, menu row — and no confirmation click')
    assert.deepEqual(keys, [{ action: 'key', key: 'ESC' }], 'the dialog is cancelled with Escape')
    assert.equal(existsSync(result.dialog), true, 'the dialog is captured as evidence')
    assert.equal(result.confirmation.cancelled, true, 'and the cancellation is verified, not assumed')
    assert.equal(result.reason, undefined)
  } finally {
    rmSync(SCRATCH, { recursive: true, force: true })
  }
})

test('a dry run that left the dialog on screen says so instead of claiming it cancelled', async () => {
  const dir = profileDir()
  try {
    const screen = withIcon(400, 300, 100, 60)
    const template = crop(screen, { x: 100, y: 60, width: 10, height: 10 })
    // The same picture handed out for both the dialog capture and the check after Escape: this is what
    // a dialog that did not close looks like. It must be reported, because that modal's default button
    // is the quit we were avoiding.
    const dialog = withIcon(400, 300, 10, 10, 3)
    const { hooks } = fakes({ screens: [screen, dialog, dialog] })

    const result = await quitApplicationViaTray({
      dir,
      profile: { ...BUILT_IN_PROFILE, scale: 1, region: { x: 0, y: 0, width: 400, height: 300 }, chevron: { x: 380, y: 290 }, menuOffset: { x: 20, y: -30 }, confirm: { x: 200, y: 150 }, dialog: { x: 0, y: 0, width: 400, height: 300 } },
      template,
      dryRun: true,
      hooks,
    })

    assert.equal(result.confirmation.cancelled, false)
    assert.match(result.reason, /没能确认确认框已经取消/)
    assert.match(result.reason, /平均差/)
    assert.ok(result.timeline.some((entry) => entry.step === 'dry run: the dialog is still on screen'))
  } finally {
    rmSync(SCRATCH, { recursive: true, force: true })
  }
})

test('with no picture and no name there is nothing to do, and that is refused rather than guessed', async () => {
  const dir = profileDir()
  try {
    const { hooks } = fakes()
    await assert.rejects(() => quitApplicationViaTray({ dir, hooks }), QuitError)
  } finally {
    rmSync(SCRATCH, { recursive: true, force: true })
  }
})

test('fallback:false means a failed match is reported instead of looked for', async () => {
  const dir = profileDir()
  try {
    const screen = withIcon(400, 300, 10, 10, 1)
    const { hooks, clicks } = fakes({ screens: [screen, screen] })
    const result = await quitApplicationViaTray({
      dir,
      name: 'App',
      profile: { ...BUILT_IN_PROFILE, scale: 1, region: { x: 0, y: 0, width: 400, height: 300 }, chevron: { x: 380, y: 290 } },
      template: noise(12, 12, 9),
      fallback: false,
      hooks,
    })
    assert.equal(result.clicked, false)
    assert.equal(result.mode, null)
    assert.match(result.reason, /不允许走笨办法/)
    assert.deepEqual(clicks.map((click) => click.button), ['left', 'left'], 'still only the chevron')
  } finally {
    rmSync(SCRATCH, { recursive: true, force: true })
  }
})

test('the tray icon the slow way cuts matches the next capture at full score', () => {
  // The claim the learning rests on: a template cut from a capture of the icon finds that icon again.
  const screen = withIcon(400, 300, 120, 80)
  const piece = crop(screen, { x: 120, y: 80, width: 10, height: 10 })
  const found = matchTemplate(screen, piece)
  assert.equal(found.matches.length, 1)
  assert.deepEqual({ x: found.matches[0].pixel.x, y: found.matches[0].pixel.y }, { x: 120, y: 80 })
  assert.ok(found.matches[0].score > 0.999)
})
