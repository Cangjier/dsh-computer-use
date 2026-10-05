/**
 * Offline checks for the tray: the geometry, the blob clustering, and the two ordering rules that cost
 * the most to get right.
 *
 * Almost every number in this file is one that was **measured on this machine** (2026-10-05, a
 * 2560x1600 display at 200% scaling), not one the code happened to produce:
 *
 *   - the notification area is `TrayNotifyWnd` at (2048,1520,512x80), and its first child is a
 *     `Button` (2048,1520,48x80) — the chevron;
 *   - the pinned-icons `ToolbarWindow32` measures 0x0, so nothing is pinned and every icon is behind
 *     that chevron;
 *   - the hidden-icons flyout is `NotifyIconOverflowWindow` at (2004,1384,136x136) and holds four
 *     icons in a 2x2 grid of 68-pixel cells;
 *   - the DeepSeek Harness icon is the bottom-right one, at (2105,1487), and it has **no tooltip**.
 *
 * The blob rectangles below are the ones the region walk actually produced on that flyout capture,
 * which is why they look like the parts of icons rather than like icons.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createImage, setPixel } from '../src/core/png.mjs'
import {
  TRAY_DPI,
  boxChange,
  captureRegion,
  changeNearPoint,
  clampRect,
  clusterIconBoxes,
  expandRect,
  findTrayIcon,
  flyoutRegion,
  isPerMonitorAwareness,
  looksLikeDialog,
  maskRect,
  newWindowEntries,
  normaliseRect,
  parkPoint,
  pickChange,
  pickChevron,
  pickChild,
  pickConfirmLine,
  rectArea,
  rectCentre,
  rectsWithin,
  summariseMenu,
  trayBlobs,
  trayLayout,
  unionRects,
  visibleIconRegion,
} from '../src/core/tray.mjs'
import { TOOL_ORDER, lookupTool } from '../src/tools/registry.mjs'
import { normalizeConfig } from '../index.mjs'
import { toolDefinitions } from '../src/tools/index.mjs'

/** The `-Action shell` report as this machine returns it, trimmed to the fields the layout reads. */
const SHELL_REPORT = {
  ok: true,
  taskbar: { handle: 65728, class: 'Shell_TrayWnd', visible: true, pid: 2344, rect: { x: 0, y: 1520, width: 2560, height: 80 } },
  notifyArea: { handle: 65824, class: 'TrayNotifyWnd', visible: true, pid: 2344, rect: { x: 2048, y: 1520, width: 512, height: 80 } },
  notifyAreaChildren: [
    { handle: 65826, class: 'Button', visible: true, pid: 2344, rect: { x: 2048, y: 1520, width: 48, height: 80 } },
    { handle: 65836, class: 'ToolbarWindow32', visible: true, pid: 2344, rect: null },
    { handle: 65838, class: 'SysPager', visible: true, pid: 2344, rect: { x: 2096, y: 1520, width: 96, height: 80 } },
    { handle: 65842, class: 'TrayInputIndicatorWClass', visible: true, pid: 2344, rect: { x: 2192, y: 1520, width: 116, height: 80 } },
    { handle: 65850, class: 'TrayClockWClass', visible: true, pid: 2344, rect: { x: 2308, y: 1520, width: 146, height: 80 } },
    { handle: 65854, class: 'TrayButton', visible: true, pid: 2344, rect: { x: 2454, y: 1520, width: 96, height: 80 } },
    { handle: 65858, class: 'TrayShowDesktopButtonWClass', visible: true, pid: 2344, rect: { x: 2550, y: 1520, width: 10, height: 80 } },
  ],
  overflow: { handle: 65832, class: 'NotifyIconOverflowWindow', visible: false, pid: 2344, rect: { x: 2004, y: 1384, width: 136, height: 136 } },
  overflowChildren: [{ handle: 65834, class: 'ToolbarWindow32', visible: false, pid: 2344, rect: { x: 2004, y: 1384, width: 136, height: 136 } }],
  popup: null,
  autoHide: 0,
  alwaysOnTop: false,
  screen: { width: 2560, height: 1600 },
  virtual: { x: 0, y: 0, width: 2560, height: 1600 },
  requested: 'permonitorv2',
  applied: 'ok',
  awareness: 'per-monitor',
}

/**
 * Every blob the walk produced on the real flyout capture, in the order it produced them. This is the
 * measurement, not an illustration: four icons arrive as thirty components, because a region walk
 * cannot cross a colour jump and an icon is an outline, a highlight, a shadow and several strokes.
 */
const FLYOUT_BLOBS = [
  { x: 89, y: 22, width: 12, height: 24, pixels: 153, colour: [252, 252, 252] },
  { x: 103, y: 22, width: 12, height: 24, pixels: 148, colour: [252, 252, 252] },
  { x: 26, y: 94, width: 16, height: 16, pixels: 144, colour: [241, 243, 245] },
  { x: 19, y: 18, width: 21, height: 28, pixels: 132, colour: [4, 7, 7] },
  { x: 33, y: 34, width: 16, height: 16, pixels: 128, colour: [254, 194, 19] },
  { x: 116, y: 15, width: 17, height: 21, pixels: 115, colour: [199, 199, 200] },
  { x: 90, y: 95, width: 21, height: 16, pixels: 112, colour: [45, 49, 57] },
  { x: 21, y: 20, width: 12, height: 12, pixels: 110, colour: [255, 255, 255] },
  { x: 35, y: 20, width: 12, height: 12, pixels: 110, colour: [255, 255, 255] },
  { x: 22, y: 34, width: 11, height: 13, pixels: 91, colour: [255, 255, 255] },
  { x: 37, y: 93, width: 10, height: 20, pixels: 76, colour: [43, 151, 249] },
  { x: 21, y: 89, width: 18, height: 12, pixels: 71, colour: [83, 176, 251] },
  { x: 22, y: 103, width: 19, height: 14, pixels: 64, colour: [23, 142, 250] },
  { x: 117, y: 35, width: 19, height: 10, pixels: 44, colour: [198, 198, 199] },
  { x: 42, y: 22, width: 7, height: 14, pixels: 40, colour: [4, 7, 7] },
  { x: 92, y: 101, width: 8, height: 8, pixels: 37, colour: [246, 246, 247] },
  { x: 98, y: 26, width: 10, height: 9, pixels: 33, colour: [186, 186, 186] },
  { x: 96, y: 19, width: 19, height: 9, pixels: 29, colour: [182, 182, 182] },
  { x: 87, y: 21, width: 9, height: 19, pixels: 29, colour: [182, 182, 182] },
  { x: 89, y: 40, width: 19, height: 9, pixels: 29, colour: [182, 182, 182] },
  { x: 96, y: 30, width: 8, height: 10, pixels: 21, colour: [183, 183, 183] },
  { x: 35, y: 34, width: 4, height: 8, pixels: 20, colour: [255, 255, 255] },
  { x: 108, y: 38, width: 9, height: 9, pixels: 17, colour: [182, 182, 182] },
  { x: 19, y: 94, width: 1, height: 15, pixels: 15, colour: [171, 207, 238] },
  { x: 20, y: 95, width: 1, height: 15, pixels: 15, colour: [109, 182, 245] },
  { x: 47, y: 95, width: 1, height: 14, pixels: 14, colour: [105, 180, 245] },
  { x: 48, y: 95, width: 1, height: 14, pixels: 14, colour: [173, 207, 237] },
  { x: 99, y: 22, width: 5, height: 4, pixels: 12, colour: [183, 183, 183] },
  { x: 101, y: 36, width: 5, height: 8, pixels: 12, colour: [199, 199, 199] },
  { x: 40, y: 38, width: 2, height: 6, pixels: 12, colour: [5, 7, 8] },
].map((blob) => ({ box: { x: blob.x, y: blob.y, width: blob.width, height: blob.height }, pixels: blob.pixels, colour: blob.colour }))

const FLYOUT_REGION = { x: 2004, y: 1384, width: 136, height: 136 }

test('the chevron is the Button child, not the TrayButton beside it', () => {
  const children = SHELL_REPORT.notifyAreaChildren
  const chevron = pickChevron(children)
  assert.equal(chevron.handle, 65826, 'matched by exact class name: TrayButton is a different class')
  assert.deepEqual(chevron.rect, { x: 2048, y: 1520, width: 48, height: 80 })
  // The bar also carries TrayButton (the notification centre) and TrayShowDesktopButtonWClass; a
  // substring test for "Button" would pick one of those and unfold nothing.
  assert.equal(pickChild(children, 'TrayButton').handle, 65854)
  assert.equal(pickChild(children, 'SysPager').handle, 65838)
})

test('a zero-area rectangle is no rectangle, not a position at the origin', () => {
  // The pinned-icons toolbar really does measure 0x0 when nothing is pinned. Read as a rectangle it
  // would put an icon at (0,0), which is the top-left corner of the screen.
  assert.equal(normaliseRect({ x: 0, y: 0, width: 0, height: 0 }), null)
  assert.deepEqual(normaliseRect({ x: 1, y: 2, width: 3, height: 4 }), { x: 1, y: 2, width: 3, height: 4 })
  assert.equal(normaliseRect(null), null)
  assert.equal(pickChild(SHELL_REPORT.notifyAreaChildren, 'ToolbarWindow32'), null)
})

test('per-monitor awareness is the only one in which pixels are click points', () => {
  assert.equal(isPerMonitorAwareness('per-monitor'), true)
  assert.equal(isPerMonitorAwareness('per-monitor-v2'), true)
  assert.equal(isPerMonitorAwareness('unaware'), false)
  assert.equal(isPerMonitorAwareness(null), false)
})

test('the layout reports the flyout as closed, and the chevron as the way in', () => {
  const layout = trayLayout(SHELL_REPORT)
  assert.equal(layout.physical, true)
  assert.equal(layout.overflowOpen, false)
  assert.deepEqual(layout.chevron.point, { x: 2072, y: 1560 })
  assert.deepEqual(layout.screen, { x: 0, y: 0, width: 2560, height: 1600 })
  assert.deepEqual(layout.warnings, [])

  // With the flyout open, the same report says so — that is the fact the search keys off.
  const open = trayLayout({ ...SHELL_REPORT, overflow: { ...SHELL_REPORT.overflow, visible: true } })
  assert.equal(open.overflowOpen, true)
})

test('a refused per-monitor pin is reported rather than absorbed', () => {
  const layout = trayLayout({ ...SHELL_REPORT, awareness: 'unaware', applied: 'refused' })
  assert.equal(layout.physical, false)
  assert.equal(layout.warnings.length, 1)
  assert.match(layout.warnings[0], /per-monitor/)
})

test('the icon regions are the parts of the bar that hold icons, not the clock or the IME', () => {
  const layout = trayLayout(SHELL_REPORT)
  // Pager (2096) and chevron (2048) only: the pinned toolbar has no area.
  assert.deepEqual(visibleIconRegion(layout), { x: 2048, y: 1520, width: 144, height: 80 })
  assert.deepEqual(flyoutRegion(layout), FLYOUT_REGION)
})

test('thirty blob rectangles cluster into the four icons of the flyout', () => {
  const clusters = clusterIconBoxes(FLYOUT_BLOBS, { region: FLYOUT_REGION, mergeGap: 8 })
  assert.equal(clusters.length, 4)
  // Reading order: the top-right icon starts highest, then the top-left one, then the bottom row.
  assert.deepEqual(clusters.map((cluster) => cluster.box), [
    { x: 87, y: 15, width: 49, height: 34 },
    { x: 19, y: 18, width: 30, height: 32 },
    { x: 21, y: 89, width: 26, height: 28 },
    { x: 90, y: 95, width: 21, height: 16 },
  ])
  assert.deepEqual(clusters.map((cluster) => cluster.members), [12, 7, 4, 2])
  // The DeepSeek Harness icon is the last one, and its centre converted to screen coordinates is the
  // point that was right-clicked by hand before any of this code existed: (2105,1487).
  assert.deepEqual(clusters[3].centre, { x: 101, y: 103 })
  assert.deepEqual(
    { x: FLYOUT_REGION.x + clusters[3].centre.x, y: FLYOUT_REGION.y + clusters[3].centre.y },
    { x: 2105, y: 1487 },
  )
})

test('a merge gap that is too small reports more icons than there are', () => {
  // With no gap at all, only components that physically overlap still merge — so the same four icons
  // come back as nine. The gap is what joins the pieces that are near each other but not touching, and
  // it is why the first version of this, which clustered nothing, reported thirty.
  assert.equal(clusterIconBoxes(FLYOUT_BLOBS, { region: FLYOUT_REGION, mergeGap: 0, minSide: 1 }).length, 9)
  assert.equal(clusterIconBoxes(FLYOUT_BLOBS, { region: FLYOUT_REGION, mergeGap: 8 }).length, 4)
  // A gap wide enough to jump an icon cell is the other failure mode: the four icons become one. The
  // two rows are 40 pixels apart, so 40 is exactly the gap that still keeps them separate.
  assert.equal(clusterIconBoxes(FLYOUT_BLOBS, { region: FLYOUT_REGION, mergeGap: 40 }).length, 2)
  assert.equal(clusterIconBoxes(FLYOUT_BLOBS, { region: FLYOUT_REGION, mergeGap: 60 }).length, 1)
})

test('the gap between two icon cells is wider than the gap inside one glyph', () => {
  // With a merge gap of 8 the two top icons stay apart, because their boxes are 40 pixels apart.
  assert.equal(rectsWithin({ x: 19, y: 18, width: 30, height: 32 }, { x: 89, y: 15, width: 44, height: 31 }, 8), false)
  // The pieces of one glyph are within it.
  assert.equal(rectsWithin({ x: 19, y: 18, width: 21, height: 28 }, { x: 42, y: 22, width: 7, height: 14 }, 8), true)
})

test('the blob walk finds drawn shapes and ignores the backdrop, its holes and a hairline rule', () => {
  // A synthetic tray strip: a flat backdrop, one dark square (an icon), one coloured square (another
  // icon), a hole punched in the backdrop, and a hairline rule across the full width.
  const image = createImage(80, 80, [231, 231, 231, 255])
  for (let y = 10; y < 26; y += 1) for (let x = 10; x < 26; x += 1) setPixel(image, x, y, [10, 10, 10, 255])
  for (let y = 40; y < 60; y += 1) for (let x = 40; x < 60; x += 1) setPixel(image, x, y, [40, 150, 250, 255])
  // The hole is the backdrop colour, so it must not become a blob.
  for (let y = 12; y < 18; y += 1) for (let x = 12; x < 18; x += 1) setPixel(image, x, y, [231, 231, 231, 255])
  for (let x = 0; x < 80; x += 1) setPixel(image, x, 70, [200, 200, 200, 255])

  const { blobs, backdrop } = trayBlobs(image, { minPixels: 8 })
  assert.equal(backdrop.colour[0], 231)
  const boxes = blobs.map((blob) => blob.box).sort((left, right) => left.y - right.y)
  assert.equal(blobs.length, 2, 'two icons: the hole is the backdrop colour, and the rule is wider than half the picture')
  assert.deepEqual(boxes[0], { x: 10, y: 10, width: 16, height: 16 })
  assert.deepEqual(boxes[1], { x: 40, y: 40, width: 20, height: 20 })
  // The rule is 80 wide, which is more than half the picture, so the backdrop catch removes it. Without
  // it the rule would join both icons into one candidate spanning the whole strip.
  assert.equal(boxes.some((box) => box.width === 80), false)
  const withRule = trayBlobs(image, { minPixels: 8, maxSide: 200 })
  assert.equal(withRule.blobs.length, 3, 'and with the cap lifted, the rule is what comes back')
})

test('masking the icon cell leaves only the thing that appeared elsewhere', () => {
  const field = { width: 10, height: 4, values: new Uint8Array(40) }
  field.values[0 * 10 + 1] = 200 // the icon lighting up under the pointer
  field.values[3 * 10 + 8] = 200 // the tooltip that appeared
  const masked = maskRect(field, { x: 0, y: 0, width: 4, height: 4 })
  assert.equal(masked.values[1], 0)
  assert.equal(masked.values[38], 200)
  assert.equal(field.values[1], 200, 'the original field is not modified')
})

test('a menu is the heaviest group of nearby changes, not the biggest single one', () => {
  const field = { width: 40, height: 40, values: new Uint8Array(1600) }
  // Menu items painted over a similar background: three separate lines, near each other.
  for (let x = 5; x < 30; x += 1) {
    field.values[10 * 40 + x] = 30
    field.values[14 * 40 + x] = 30
    field.values[18 * 40 + x] = 30
  }
  // A clock digit ticking somewhere else, far away and small.
  field.values[38 * 40 + 39] = 60

  const change = pickChange(field, { minPixels: 2, mergeGap: 24 })
  assert.deepEqual(change.box, { x: 5, y: 10, width: 25, height: 9 })
  assert.equal(change.clusters, 3, 'the three lines are one menu because they are close together')
  assert.equal(change.pixels, 75)
  // Three lines of 25 pixels, each changed by 30.
  assert.equal(boxChange(field, change.box), 2250)
  // With a merge gap too small to join the lines, the clock digit would not win — the lines are still
  // heavier — so the gap only decides whether the menu comes back as one box or as three.
  const scattered = pickChange(field, { minPixels: 2, mergeGap: 0 })
  assert.equal(scattered.clusters, 1)
})

test('a change far from the pointer is not this hover\'s tooltip', () => {
  // Hovering the chevron — which has no tooltip — once came back named `>46`, because the minute digit
  // of the clock turned over 240 pixels away and was the only thing that changed in the probe region.
  const nearby = { box: { x: 60, y: -40, width: 240, height: 38 } }
  assert.equal(changeNearPoint(nearby, { x: 100, y: 0 }, 200), true)
  const faraway = { box: { x: 300, y: -30, width: 40, height: 20 } }
  assert.equal(changeNearPoint(faraway, { x: 0, y: 0 }, 200), false)
  assert.equal(changeNearPoint(faraway, { x: 0, y: 0 }, 400), true)
  assert.equal(changeNearPoint(null, { x: 0, y: 0 }), false)
})

/**
 * The confirmation dialog measured on this machine (1760x894 desktop): a `Chrome_WidgetWin_1` window
 * titled `DeepSeek Harness` at (600,250,540x230), whose heading and whose primary button both read
 * `退出`. The lines below are window-relative, which is the space a window capture produces.
 */
const DIALOG_LINES = [
  { text: 'DeepSeek Harness', x: 90, y: 26, width: 200, height: 26 },
  { text: '退出 DeepSeek Harness?', x: 90, y: 80, width: 330, height: 34 },
  { text: '当前正在运行的任务将会中断', x: 90, y: 128, width: 300, height: 24 },
  { text: '退出', x: 315, y: 197, width: 90, height: 30 },
  { text: '取消', x: 420, y: 197, width: 90, height: 30 },
]

test('a new window is recognised by handle, not by title', () => {
  const main = { handle: 131544, pid: 1052, title: 'DeepSeek Harness', x: -11, y: -11, width: 1782, height: 856 }
  const dialog = { handle: 7275128, pid: 1052, title: 'DeepSeek Harness', x: 600, y: 250, width: 540, height: 230 }
  // The dialog carries the application's own title, so a title test would answer the main window.
  assert.deepEqual(newWindowEntries([main], [main, dialog]), [dialog])
  assert.deepEqual(newWindowEntries([main, dialog], [main, dialog]), [])
})

test('only a small window counts as a dialog', () => {
  const screen = { width: 1760, height: 894 }
  const dialog = { handle: 1, width: 540, height: 230 }
  const settings = { handle: 2, width: 1500, height: 800 }
  const gone = { handle: 3, width: 0, height: 0 }
  assert.equal(looksLikeDialog(dialog, screen), true)
  assert.equal(looksLikeDialog(settings, screen), false, '应用自己开的一扇设置窗口不该被当成确认框去点')
  assert.equal(looksLikeDialog(gone, screen), false)
  assert.equal(looksLikeDialog(null, screen), false)
})

test('the affirmative button is the lowest matching line, not the question above it', () => {
  const button = pickConfirmLine(DIALOG_LINES)
  // The heading and the button both read 退出; the button is 117 pixels lower.
  assert.equal(button.text, '退出')
  assert.deepEqual({ x: button.x, y: button.y }, { x: 315, y: 197 })
  // Pressing the heading would do nothing at all and look like a successful click.
  assert.notEqual(button.y, 80)
})

test('cancel words are never chosen, and a dialog without a yes is refused', () => {
  assert.equal(pickConfirmLine([{ text: '取消', x: 10, y: 200, width: 60, height: 30 }]), null)
  assert.equal(pickConfirmLine([{ text: '否', x: 10, y: 200, width: 60, height: 30 }]), null)
  // 否 is not in the vocabulary at all: it is a cancel, and clicking it would silently drop the command.
  assert.equal(pickConfirmLine([{ text: 'No', x: 10, y: 200, width: 60, height: 30 }]), null)
  assert.equal(pickConfirmLine([]), null)
  // A vocabulary the caller supplies wins, so a non-Chinese interface is answerable.
  assert.equal(pickConfirmLine([{ text: 'Quit', x: 10, y: 200, width: 60, height: 30 }], { vocabulary: ['Quit'] }).text, 'Quit')
})

test('two buttons in one row: the leftmost wins, which is where the primary one sits', () => {
  const lines = [
    { text: '确定', x: 300, y: 300, width: 60, height: 30 },
    { text: '确定', x: 200, y: 300, width: 60, height: 30 },
  ]
  assert.equal(pickConfirmLine(lines).x, 200)
})

test('a capture whose size disagrees with the request is reported, not quietly converted', () => {
  const clean = captureRegion({ path: 'x.png', x: 100, y: 200, width: 40, height: 30 }, { width: 40, height: 30 })
  assert.equal(clean.warning, null)
  assert.deepEqual(clean.region, { x: 100, y: 200, width: 40, height: 30 })

  const scaled = captureRegion({ path: 'x.png', x: 100, y: 200, width: 40, height: 30 }, { width: 80, height: 60 })
  assert.match(scaled.warning, /捕获被缩放/)
  assert.deepEqual(scaled.region, { x: 100, y: 200, width: 80, height: 60 })
})

test('the pointer parks on the empty middle of the bar, so the previous tooltip can fade', () => {
  const layout = trayLayout(SHELL_REPORT)
  assert.deepEqual(parkPoint(layout), { x: 896, y: 1560 })
})

test('rectangle arithmetic clips to the screen and unions without inventing a position', () => {
  // A probe that starts 10 pixels off the left edge keeps the 190 that are on it. Clamping only the
  // origin would stretch it to 200 and copy pixels that were never in the intended region.
  assert.deepEqual(clampRect({ x: -10, y: 1500, width: 200, height: 200 }, { width: 2560, height: 1600 }), { x: 0, y: 1500, width: 190, height: 100 })
  assert.deepEqual(clampRect({ x: 2500, y: 1500, width: 200, height: 200 }, { width: 2560, height: 1600 }), { x: 2500, y: 1500, width: 60, height: 100 })
  assert.deepEqual(clampRect({ x: 10, y: 10, width: 20, height: 20 }, { width: 2560, height: 1600 }), { x: 10, y: 10, width: 20, height: 20 })
  assert.deepEqual(unionRects([null, { x: 4, y: 4, width: 2, height: 2 }, { x: 10, y: 10, width: 2, height: 2 }]), { x: 4, y: 4, width: 8, height: 8 })
  assert.equal(unionRects([null]), null)
  assert.deepEqual(expandRect({ x: 10, y: 10, width: 4, height: 4 }, 2), { x: 8, y: 8, width: 8, height: 8 })
  assert.deepEqual(rectCentre({ x: 0, y: 0, width: 48, height: 80 }), { x: 24, y: 40 })
  assert.equal(rectArea(null), 0)
  assert.equal(TRAY_DPI, 'permonitorv2')
})

/**
 * The two ordering rules below are the ones that were wrong first and that no single-shot test would
 * have caught. Both are driven through injected seams, so neither touches a desktop.
 */
const fakeInventory = (scope, icons) => ({
  scope,
  region: scope === 'overflow' ? FLYOUT_REGION : { x: 2048, y: 1520, width: 144, height: 80 },
  shot: 'x.png',
  blobs: icons.length,
  backdrop: null,
  candidates: icons.length,
  icons: icons.map((icon, index) => ({ id: index, scope, name: null, point: icon.point, box: null, tipText: null, ...icon })),
  named: [],
  hovers: 0,
  menus: 0,
  notes: [],
  growth: null,
})

test('the flyout is re-checked after the visible pass, because hovering can dismiss it', async () => {
  // The first reading says the flyout is open; the second says it is closed. Trusting the first is how
  // the search once segmented the application's own window and found a microphone button in the tray.
  const readings = [trayLayout({ ...SHELL_REPORT, overflow: { ...SHELL_REPORT.overflow, visible: true } }), trayLayout(SHELL_REPORT)]
  let readIndex = 0
  const reveals = []

  const result = await findTrayIcon({
    name: 'Nothing',
    hooks: {
      shell: async () => readings[Math.min(readIndex++, readings.length - 1)],
      inventory: async (request) => fakeInventory(request.scope, []),
      reveal: async () => {
        reveals.push('reveal')
        return { opened: true, alreadyOpen: false, changed: true, change: null, layout: trayLayout({ ...SHELL_REPORT, overflow: { ...SHELL_REPORT.overflow, visible: true } }), warnings: [] }
      },
    },
  })

  assert.equal(reveals.length, 1, 'the closed second reading must trigger a reveal')
  assert.deepEqual(result.searched.map((inventory) => inventory.scope), ['visible', 'overflow'])
})

test('an unnamed icon is matched through the menu it opens', async () => {
  const overflow = trayLayout({ ...SHELL_REPORT, overflow: { ...SHELL_REPORT.overflow, visible: true } })
  const result = await findTrayIcon({
    name: 'DeepSeek',
    hooks: {
      shell: async () => overflow,
      inventory: async (request) =>
        request.scope === 'overflow'
          ? fakeInventory('overflow', [
              { point: { x: 2038, y: 1418 }, name: 'Windows 安全中心', menuText: '' },
              { point: { x: 2105, y: 1487 }, menuText: '打开 DeepSeek Harness 退出 DeepSeek Harness', menuItems: ['打开 DeepSeek Harness', '退出 DeepSeek Harness'] },
            ])
          : fakeInventory('visible', []),
      reveal: async () => ({ opened: true, alreadyOpen: true, changed: false, change: null, layout: overflow, warnings: [] }),
    },
  })

  assert.equal(result.matches.length, 1)
  assert.deepEqual(result.matches[0].point, { x: 2105, y: 1487 }, 'the icon with no tooltip is the one that matched')
})

test('every documented action is implemented, and every action is documented', () => {
  const entry = lookupTool('computer_tray')
  assert.ok(entry, 'the registry has an entry for computer_tray')
  assert.ok(TOOL_ORDER.includes('computer_tray'))

  const config = normalizeConfig({})
  const definitions = toolDefinitions(config, { info() {}, error() {}, warn() {} })
  const tray = definitions.find((definition) => definition.name === 'computer_tray')
  assert.ok(tray, 'the tool is registered')
  assert.deepEqual(tray.parameters.properties.action.enum, Object.keys(entry.actions))
  for (const action of Object.keys(entry.actions)) {
    assert.equal(typeof entry.actions[action].summary, 'string', `${action} has a summary`)
    assert.ok(entry.actions[action].returns, `${action} says what it returns`)
  }
})

test('the tool refuses to guess when it is not told which icon to act on', async () => {
  const config = normalizeConfig({})
  const tray = toolDefinitions(config, { info() {}, error() {}, warn() {} }).find((definition) => definition.name === 'computer_tray')
  await assert.rejects(() => tray.execute({ action: 'menu' }, { cwd: process.cwd() }), /需要指定图标/)
  await assert.rejects(() => tray.execute({ action: 'invoke', name: 'x' }, { cwd: process.cwd() }), /需要 item/)
  await assert.rejects(() => tray.execute({ action: 'invoke', item: 'x', x: 10 }, { cwd: process.cwd() }), /成对给出/)
  await assert.rejects(() => tray.execute({ action: 'nonsense' }, { cwd: process.cwd() }), /unknown action/)
})

test('a menu summary carries the item texts and not the captures behind them', () => {
  const summary = summariseMenu({
    opened: true,
    box: { x: 2095, y: 1306, width: 368, height: 211 },
    boxSource: 'diff',
    items: [{ text: '打开 DeepSeek Harness', x: 2279, y: 1347 }],
    shot: 'menu.png',
    evidence: { region: {}, box: {}, before: { width: 1 }, open: { width: 1 } },
  })
  assert.deepEqual(summary.items, ['打开 DeepSeek Harness'])
  assert.equal(summary.evidence, undefined)
  assert.equal(summary.boxSource, 'diff')
})
