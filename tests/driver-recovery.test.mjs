/**
 * The recovery path for a device channel whose client binary has been deleted.
 *
 * The failure this file is about: the virtual HID input channel is two halves with different lifetimes. The
 * driver is installed software — it lands in the driver store and in System32\drivers and survives a reboot, a
 * fresh checkout and a working-tree cleanup. The client is a build product under `components/vhfkey/out`,
 * which `.gitignore` excludes, so `git clean -xdf` deletes it.
 *
 * The result is a machine where the driver is installed, running and perfectly usable, and both device
 * transports report unavailable because the 54 KB program that submits their reports is gone. That state is
 * indistinguishable, from the old report, from "the driver is broken" — and the old report told the reader to
 * rebuild the driver, reinstall it and reboot. Three disruptive steps, one of them a machine restart, to
 * restore a file that one compile produces without any of them.
 *
 * So the two things tested here are the two things that decide which repair comes out:
 *
 *   classifyDriverQuery   must tell "never installed" from "installed but stopped" from "unparseable", because
 *                         only the first of those justifies downloading a WDK
 *   virtualHidRemedy      must, for a running driver, prescribe the client-only repair and mention neither a
 *                         driver reinstall nor a reboot
 *
 * Both are pure functions, which is why they can be tested at all: what they return is a set of instructions
 * for a human, and a wrong answer is not an exception, it is a wasted afternoon.
 *
 * @module computer-use/tests/driver-recovery
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { classifyDriverQuery, virtualHidRemedy } from '../src/core/automation.mjs'

const ROOT = resolve(fileURLToPath(import.meta.url), '..', '..')
const COMPONENT = resolve(ROOT, 'components', 'vhfkey')

/** Real `sc query vhfhid` output from this machine, with the driver installed and running. */
const RUNNING_OUTPUT = [
  'SERVICE_NAME: vhfhid ',
  '        TYPE               : 1  KERNEL_DRIVER  ',
  '        STATE              : 4  RUNNING ',
  '                                (STOPPABLE, NOT_PAUSABLE, IGNORES_SHUTDOWN)',
  '        WIN32_EXIT_CODE    : 0  (0x0)',
  '        SERVICE_EXIT_CODE  : 0  (0x0)',
].join('\r\n')

/** Real `sc query` output for a service that does not exist: ERROR_SERVICE_DOES_NOT_EXIST, 1060. */
const ABSENT_OUTPUT = [
  '[SC] EnumQueryServicesStatus:OpenService FAILED 1060:',
  '',
  'The specified service does not exist as an installed service.',
].join('\r\n')

// ---------------------------------------------------------------------------------------------
// Reading the driver's state
// ---------------------------------------------------------------------------------------------

test('a running vhfhid service reads as installed and running', () => {
  assert.deepEqual(classifyDriverQuery(RUNNING_OUTPUT, 0), {
    installed: true,
    running: true,
    state: 'RUNNING',
  })
})

test('a stopped service reads as installed but not running', () => {
  // This is a real state and a different repair from "absent": the driver package is on the machine, so
  // starting it again is worth trying before anything is rebuilt or reinstalled.
  const stopped = 'SERVICE_NAME: vhfhid\r\n        TYPE               : 1  KERNEL_DRIVER\r\n        STATE              : 1  STOPPED'
  assert.deepEqual(classifyDriverQuery(stopped, 0), {
    installed: true,
    running: false,
    state: 'STOPPED',
  })
})

test('error 1060 reads as absent, by exit code or by the text of the message', () => {
  const expected = { installed: false, running: false, state: 'absent' }
  // The exit code is how `sc.exe` reports it; the text is what a caller who only captured output has.
  assert.deepEqual(classifyDriverQuery(ABSENT_OUTPUT, 1060), expected)
  assert.deepEqual(classifyDriverQuery(ABSENT_OUTPUT, null), expected)
})

test('unparseable output is unknown, never absent', () => {
  // The distinction is load-bearing. "Absent" prescribes a WDK download, a signed-driver install and a
  // reboot; "unknown" does not. Anything that cannot be read must therefore fall on the cheap side, or a
  // capture that failed for an unrelated reason sends the reader off to reinstall a working driver.
  for (const junk of ['', 'Access is denied.', 'SERVICE_NAME: vhfhid']) {
    assert.equal(classifyDriverQuery(junk, null).state, 'unknown', `misread: ${JSON.stringify(junk)}`)
    assert.notEqual(classifyDriverQuery(junk, null).state, 'absent')
  }
})

// ---------------------------------------------------------------------------------------------
// Choosing the repair
// ---------------------------------------------------------------------------------------------

test('a running driver gets the client-only repair, with no driver reinstall and no reboot', () => {
  // The regression this whole file exists for. On the machine that motivated it the driver was RUNNING and
  // only the client was gone, so prescribing `clean-install.ps1` and a restart was both unnecessary and
  // disruptive.
  const remedy = virtualHidRemedy({ installed: true, running: true, state: 'RUNNING' })
  assert.equal(remedy.scope, 'client')

  const text = remedy.steps.join('\n')
  assert.match(text, /build-client\.ps1/, 'the client-only entry point must be named')
  assert.doesNotMatch(text, /clean-install/, 'the driver must not be reinstalled when only the client is gone')
  assert.doesNotMatch(text, /(?<!client-)build\.ps1/, 'the full build requires the WDK and must not be prescribed')
  // A prescribed reboot is a step that *begins* with 重启. The text may still contain "不需要重启" — that is the
  // reassurance that this repair avoids one, and asserting on the bare word would reject its own good news.
  assert.equal(
    remedy.steps.some((step) => step.trim().startsWith('重启')),
    false,
    'no reboot may be prescribed when only the client is gone',
  )
})

test('an absent driver gets both halves, and does prescribe the reboot', () => {
  const remedy = virtualHidRemedy({ installed: false, running: false, state: 'absent' })
  assert.equal(remedy.scope, 'driver+client')

  const text = remedy.steps.join('\n')
  assert.match(text, /(?<!client-)build\.ps1/, 'the driver has to be built, and that needs the WDK')
  assert.match(text, /clean-install\.ps1/, 'the driver package has to be installed')
  assert.equal(
    remedy.steps.some((step) => step.trim().startsWith('重启')),
    true,
    'a kernel driver only enters the input stack after a reboot',
  )
  assert.match(text, /WDK/, 'the WDK requirement must be stated, since it is the expensive part')
})

test('a driver that is installed but not running is told to start it before rebuilding anything', () => {
  const remedy = virtualHidRemedy({ installed: true, running: false, state: 'STOPPED' })
  assert.equal(remedy.scope, 'driver')
  assert.match(remedy.steps[0], /sc query vhfhid/)
  assert.match(remedy.steps[0], /sc start vhfhid/, 'starting it is the cheap first move and must be named')
})

test('an unreadable driver state is treated as driver trouble, not as a missing installation', () => {
  // "unknown" must not inherit the absent branch's "never installed: build it and reboot" framing. A capture
  // that failed for an unrelated reason — access denied, a truncated read — would otherwise send the reader off
  // to rebuild a driver that may be perfectly fine.
  const unknown = virtualHidRemedy(classifyDriverQuery('', null))
  const absent = virtualHidRemedy({ installed: false, running: false, state: 'absent' })
  assert.equal(unknown.scope, 'driver')
  assert.notEqual(unknown.scope, absent.scope, 'unknown must not collapse into absent')
  assert.equal(
    unknown.summary.includes('从未安装'),
    false,
    'an unreadable state must not claim the driver was never installed',
  )
  assert.equal(unknown.summary.includes('unknown'), true, 'the state that could not be read must be named')
})

test('every repair ends by proving that input actually arrives', () => {
  // Availability is not delivery: a device can accept every report while nothing acts on it. The pointer
  // canary is the only step that answers the real question, so no repair may stop short of it.
  const states = [
    { installed: true, running: true, state: 'RUNNING' },
    { installed: true, running: false, state: 'STOPPED' },
    { installed: false, running: false, state: 'absent' },
    { installed: false, running: false, state: 'unknown' },
  ]
  for (const driver of states) {
    const remedy = virtualHidRemedy(driver)
    assert.equal(
      remedy.steps[remedy.steps.length - 1].includes('verify_pointer'),
      true,
      `${remedy.scope}: the last step must be the pointer canary`,
    )
  }
})

// ---------------------------------------------------------------------------------------------
// The repair the tests describe must actually exist
// ---------------------------------------------------------------------------------------------

test('the client-only entry point the remedy names exists', () => {
  // A prescribed command that is not on disk is worse than no advice: the reader concludes the repository is
  // broken rather than that the machine is. The remedy names this file, so the file must be there.
  const script = resolve(COMPONENT, 'build-client.ps1')
  assert.equal(existsSync(script), true, `the client-only build script is missing: ${script}`)

  const text = readFileSync(script, 'utf8')
  assert.match(text, /vhfctl\.cpp/, 'it must compile the client')
  // The whole point of the script is that it does not go near the WDK, which is what was also deleted.
  assert.doesNotMatch(text, /wdk\.nupkg/, 'the client-only build must not require the WDK package')
  assert.doesNotMatch(text, /vhfhid\.c/, 'the client-only build must not compile the driver')
})

test('build.ps1 routes -ClientOnly to that script before resolving any WDK path', () => {
  // Routing is what makes the switch usable on the machine that needs it: a branch placed around the driver
  // steps would still resolve the WDK first and fail there, which is how the first repair attempt failed.
  const text = readFileSync(resolve(COMPONENT, 'build.ps1'), 'utf8')
  assert.match(text, /\[switch\]\$ClientOnly/, 'build.ps1 must declare the switch')
  assert.match(text, /build-client\.ps1/, 'build.ps1 must delegate to the client-only script')

  const routeAt = text.indexOf('if ($ClientOnly) {')
  const wdkAt = text.indexOf('wdk.nupkg')
  assert.notEqual(routeAt, -1, 'the -ClientOnly branch is gone')
  assert.notEqual(wdkAt, -1, 'the WDK requirement is gone; this test needs updating')
  assert.ok(
    routeAt < wdkAt,
    'the -ClientOnly reroute must come before the WDK requirement, or it cannot help the machine that needs it',
  )
})
