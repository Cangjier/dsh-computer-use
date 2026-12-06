/**
 * The cross-cutting knowledge the model needs but no single tool owns: the hazards that come with
 * driving a real desktop, the silent-failure model and how to see through it, the two coordinate
 * systems, the input paths and their trade-offs, cost, and the ordered recipes for the jobs this
 * plugin is actually used for.
 *
 * This is advice about *ordering and hazards*. It is deliberately not a routine executor: every
 * step is still the caller's to choose and to check, because deciding what to click and whether the
 * result is right is the work, not the plumbing.
 *
 * Everything here is rendered by `computer_guide {action:"rules"}` and
 * `computer_guide {action:"playbook"}`.
 *
 * @module computer-use/tools/playbook
 */

/** Rules that hold for every task, grouped so one guide action can render them. */
export const GLOBAL_RULES = {
  divisionOfLabour: [
    'This plugin acts; you decide. It moves the pointer to a coordinate, types a string, reads text back. It never decides what to click, in what order, or whether the result is acceptable.',
    'Every action is one step on the real desktop. There is no "fill in the form" or "log in" action, and there never will be: a routine written into the plugin would encode exactly the judgement the user asked you for.',
    'A routine YOU write belongs in computer_script, where it is your file, your name and your limits — and where reading it back is one call. That is the difference the plugin is built on: it ships no sequences, and it will run yours.',
    'Read what each step returned before choosing the next one. The returned values — where the pointer landed, which window was in front, which transport ran — are the evidence the next decision is made from.',
  ],
  realInput: [
    'The user\'s machine is in use while you act. The pointer genuinely moves, the keyboard genuinely types, and the window you raise takes the focus away from whatever they were doing.',
    'Input goes to the FOREGROUND window. A click aimed at a window that is not in front lands in the front one instead, which is how a stray click changes something nobody intended to touch. Pass a handle to click, click_client and click_text so the window is raised and verified first; typing takes a handle for the same reason.',
    'There is no undo. The plugin cannot reverse a click, a keystroke or a chord, and it cannot know what the application did with them.',
    'Prefer the action that refuses over the action that guesses. click_text does nothing when the label is missing; a bare click at a remembered coordinate always does something.',
    'A chord can be destructive in a window you have not identified: Ctrl+A then Delete, Alt+F4, Ctrl+W. Identify the window by title or by a fresh capture before sending one.',
  ],
  silentFailure: [
    'Injected input fails silently. A device can accept a report and the system ignore it; a click always "succeeds" whether or not it hit the control. Nothing raises an error for you.',
    'Only one action verifies its own outcome: click moves the pointer first, reads the position back, and presses only if the pointer arrived within three pixels. Everything else reports the transport that ran, not that anything happened.',
    'type and key have no arrival check at all. If the text matters, read it back: computer_locate {action:"read"} on the field\'s region.',
    'computer_env {action:"verify_pointer"} is the canary that separates "this device does not move anything" from "the coordinate was wrong". It moves the real pointer, so it is opt-in.',
    'A transport "available" answer means the device opened or the driver answered. It does not mean input arrives, and it never has.',
    'Treat a success as a hypothesis and confirm it with a capture, a text read, or the foreground window.',
  ],
  refusal: [
    'click_text does not click when the label is not found: no nearest match, no fallback coordinate, no click through a covering window.',
    'click_image follows the same rule for pictures: a template whose best score is under the floor produces clicked:false and a reason, never a click on whatever looked closest.',
    'click with a handle refuses when the foreground window is not the target, and refuses when the point belongs to another window — a covered but visible target is caught this way.',
    'A negative pointer canary removes the virtual keyboard from the automatic order, and asking for it by name then fails loudly rather than typing into nothing.',
    'focus reports whether the window actually came forward. When it did not, the next keystroke would have gone elsewhere, so the answer is meant to be read rather than assumed.',
  ],
  coordinates: [
    'Two systems exist and mixing them is the classic bug. SCREEN coordinates are pixels on the desktop; CLIENT coordinates start at a window\'s content area, below its title bar and chrome. A coordinate read off a screenshot is a screen coordinate.',
    'The content offset between them is NOT a constant: measured at (11,80) for a window at (0,0) and (35,104) for the same window at (24,24). Deriving it from a fixed chrome height aims every click one window-origin too far down and right — the click is still delivered, it simply lands on something else.',
    'computer_window {action:"calibrate"} measures it: with "arrived" it is pure arithmetic; without it, it performs one click at a provisional position and the caller reports the arrival back.',
    'Coordinates are what Windows reports to this process. On a display scaled above 100% they can differ from physical pixels; unverified on this machine, so treat a coordinate mismatch as a possibility rather than a mystery.',
    'The virtual display origin can be negative on a multi-monitor desktop: positive is not the same as on-screen.',
  ],
  transports: [
    'Three input paths exist. virtualmouse and virtualkbd are a real HID device created by this plugin\'s own driver, so nothing above the HID layer can treat their input as synthetic. sendinput is the Win32 API: dependable, needs no installation, and exactly what a hardened target may ignore. There is no filter-driver path: it was removed because it added an installation, a reboot and a silent keyboard failure for nothing the HID device did not already do better.',
    'The order tried is sendinput → virtualmouse for the pointer, and sendinput → virtualkbd for the keyboard. The device is deliberately LAST rather than first: it is the better transport, but it is the expensive one to reach — a compiled client, an installed driver, test signing left on, and a reboot — while SendInput is simply part of Windows. So the device is used when a caller names it, which is what a caller who knows the target ignores synthetic input should do.',
    'A named transport is the only way to reach the device from the automatic order, since SendInput does not fail loudly enough to fall through. That is the intended trade: pay for the driver when the target demands it, not on every call.',
    'Chinese text only types through sendinput: the virtual HID client\'s type is an ASCII key table that fails loudly on an unmapped character. The report says which path actually ran.',
    'The device paths need a locally built client (components/vhfkey/out/vhfctl.exe) and an installed driver; without them the plugin falls back to sendinput and most applications still work. The two halves have different lifetimes: the client is a build product that .gitignore excludes, so any working-tree cleanup deletes it, while the driver stays installed and running. When only the client is gone the transports report says exactly that, and the repair is `powershell -File components/vhfkey/build-client.ps1` — no WDK, no driver reinstall, no reboot.',
    'Building and installing the driver is deliberately outside these tools: it needs an administrator, it changes the boot configuration for test signing, and it needs a restart. The exact commands live in computer_env {action:"transports"}, which matches them to this machine\'s actual state, and in docs/驱动方案-重启后恢复清单.md.',
  ],
  matching: [
    'Text matching ignores case and the spaces a recogniser inserts between CJK glyphs, so `音 频` matches `音频`. Neither is a reason to retry with different text.',
    'The recogniser is a locator, not an oracle: on a real screen it read `TypeScript` as `TvoeScriDt` and `执行` as `执 彳 亍`. Large labels are reliable; small mixed-script text is not.',
    'No confidence score is reported by the Windows recogniser, so a match cannot be filtered by how sure it was. A small region read at a larger scale is the way to make small text readable.',
    'Picture matching is the other channel: image and click_image compare a template file against the capture and report where it matched, with a score from 0 to 1. The best template is a crop of a capture at the same display scale — that scores 1.000 at its own position.',
    'The picture score is the correlation after brightness and contrast are removed, so a tinted, hovered or greyed-out icon still matches its normal twin exactly; a resized one scores around 0.86–0.88, and unrelated icons stay below 0.8 in the great majority of cases. The floor is 0.85 and the best score seen is always reported, even when below it.',
    'A miss on pictures is a number, not a verdict: around 0.6–0.85 the shape is there but rendered differently — try imageScale:"auto"; near 0.5 it is not on this screen. Lowering minScore until something matches is how a click lands on the wrong icon.',
    'A template whose visible pixels are all one shade has nothing to correlate and is refused rather than matched. Flat blocks are a job for region segmentation.',
    'Structure runs four channels over one capture — OCR text, segmented regions, YOLO objects and the caller\'s templates — and each of the first three can be narrowed by a query: needles keeps matching text lines, objects keeps named COCO classes, appearance keeps named appearance classes. A filter makes the answer smaller, never the call cheaper, and each channel reports what it read against what it kept.',
    'nearbyText is the cross-channel line: every element carries the words written inside it. It is computed from everything that was READ, not from what the filters kept, so narrowing the element list never removes the evidence about a rectangle — asking for one label must not hide the others on the same button.',
    'The channels report; they do not vote. Nothing re-ranks a template match because a label was or was not on it, and no element is the average of two sources. Agreement between channels is evidence for the caller to read, not a decision the plugin makes.',
    'Each find, read or image call takes a fresh capture: the answer describes the screen at that instant. Between the capture and the click the screen can change, which is why the click carries a handle and re-checks the foreground.',
    'Text off a file is computer_ocr_read {action:"read"}: the same recogniser and the same boxes, but in the image\'s own pixels, because a file does not record which part of the desktop it came from. Its "region" is a real crop, made before recognition, which is how a small label in a saved screenshot is read reliably.',
  ],
  cost: [
    'Every action spawns at least one PowerShell process, which is the real cost: tens of milliseconds for a read of the pointer or a key, a few hundred for a click with its guards, and roughly 150–300 ms for a capture plus the file write.',
    'A screen reading adds recognition on top of its capture: about 140–200 ms for a full screen, more when the image is enlarged, less for a small window.',
    'Guarded actions cost more spawns on purpose: click with a handle looks up the window, raises it, re-reads the foreground, asks which window owns the point, moves, reads the pointer back, and only then presses.',
    'Captures write a PNG to disk. They are scratch files under the plugin\'s tmp/screens unless a path is given.',
  ],
  verification: [
    'To confirm what is on screen: computer_locate {action:"read"} for text with boxes, or computer_screen {action:"screenshot"} when the picture itself is the answer.',
    'To confirm a click landed: the click result already carries where the pointer arrived, which window owned the point and which window was in front. Follow it with a capture only when the application\'s reaction matters.',
    'To confirm a picture match: the "marked" PNG has the matches outlined on the capture it was found in, best match in red. Look at it whenever a score came out lower than you expected.',
    'To confirm a match is the control you meant: context:true puts the words written on it into nearbyText, and computer_screen {action:"structure"} carries the same annotation on every element it returns. It is a second channel reporting, not a verdict.',
    'To confirm typing landed: read the field back with read on its region. This plugin has no clipboard access, so the "select all and copy" trick is not available to it — the shell can do that if it is needed.',
    'To confirm that focus moved: computer_window {action:"foreground"}, or the "focused" field that focus itself returns.',
    'To confirm that a device works at all: computer_env {action:"verify_pointer"}, remembering that it moves the pointer.',
  ],
  scope: [
    'Windows only: the helpers are PowerShell driving Win32, and there is no macOS or Linux path.',
    'No clipboard, no UI Automation, no accessibility tree, no window-message posting. It drives the desktop the way a person does, which is why it works on applications that ignore synthetic input and why it cannot read a control\'s value directly.',
    'Drag is a real action: computer_mouse {action:"drag"} presses, travels in segments and releases, and returns a pixel comparison proving the picture moved. What is NOT available is a drag that is guaranteed to be read as one on every target — that is a transport property, not a tool property (see the traps below).',
    'No routines shipped with the plugin, and no macro recorder: each tool call is one step. Sequences you have worked out live in computer_script as files you write, read and run — the plugin provides the library and the executor, never the sequence.',
    'Not a screen recorder and not a media tool: it captures still images and reads text. Anything to do with video production belongs to the video-factory plugin.',
  ],
  troubleshooting: [
    'The click reported success and nothing happened → computer_env {action:"verify_pointer"}: a dead device moves nothing, and the action would have failed loudly had the pointer not arrived.',
    'The click landed on the wrong thing → the coordinate system: a client coordinate was passed as a screen coordinate, or the content offset was assumed. Recheck with computer_window {action:"calibrate"}.',
    'The text went to the wrong window → no handle was given to type, or focus was taken away afterwards. Read computer_window {action:"foreground"} before typing.',
    'Chinese text did not appear, or only part of it → the device transports only carry ASCII. The action falls through to SendInput; if the text still does not appear, the target is ignoring synthetic input entirely.',
    'The label cannot be found → the recogniser, not the label: read the region first, or capture it and look at the image. A smaller region at a larger scale reads better than a full screen.',
    'A saved screenshot, or a region of one, needs reading → computer_ocr_read {action:"read", image:"…", region:"x,y,w,h"}: it never touches the desktop, its crop is what makes small text legible, and the crop is left on disk as evidence of what was actually recognised.',
    'The label is found but the control has none, or the icon is the only thing that identifies it → the picture channel: make a template from a capture of this screen and use image / click_image.',
    'The picture cannot be found, or the score is 0.6–0.85 → it is drawn at another size, theme or state: retry with imageScale:"auto" and a template cut from this same screen. A score near 0.5 means it is not there.',
    'A structure filter returned an empty list → read the channel summary: "kept: 0" against a non-zero total is the filter, and the note names what was read. An empty channel and a filter that matched nothing are different facts, and confusing them sends you looking for a bug that is not there.',
    'A window will not come to the front → focus reports focused:false. Some windows refuse, and some put themselves back; act immediately after focusing rather than long afterwards.',
    'Nothing works on a target that ignores input → try "transport":"sendinput" to confirm the plugin is reaching the window at all, then the virtual HID device is the answer, and it must be built and installed first.',
    'The coordinates are off by a constant amount → the content offset, or display scaling above 100%. Calibrate, and prefer finding the label by text over remembering a coordinate.',
  ],
}

/**
 * Ordered recipes for the jobs this plugin is actually used for.
 *
 * Each step names a tool and action, why it is there, and the arguments that matter. A recipe fixes
 * the order of the calls and the guard each step needs; what to click, what to type and whether the
 * result is right stays with the caller.
 */
export const PLAYBOOKS = {
  'find-and-click-a-label': {
    title: 'Click a control by its label',
    goal: 'A named control is clicked, without the caller knowing a coordinate in advance, and the result is confirmed.',
    when: 'The user says "click the 开始演示 button" or anything else described by its text.',
    steps: [
      'computer_window {action:"find", title:"…"} — resolve the window first, so every later action can carry a handle and therefore a guard.',
      'computer_window {action:"focus", handle} — raise it and check "focused". A capture of a window behind another can be taken but not clicked.',
      'computer_locate {action:"click_text", needle:"开始演示", handle} — find the label and click it. It refuses when the label is absent, so a miss costs nothing.',
      'computer_locate {action:"read", handle} or computer_screen {action:"screenshot", handle} — confirm the application reacted, because the click only proves the pointer arrived.',
      'When the label cannot be found: capture the window, look at the image, then either read a smaller region at a larger scale or fall back to a coordinate obtained from the picture — never to a remembered one.',
    ],
    pitfalls: [
      'The matched line is text, not necessarily a button: a label beside a control matches too. Confirm the effect rather than the click.',
      'Without a handle the click has no foreground check and no ownership check — a click sent while another window is in front goes to that other window.',
    ],
  },

  'find-and-click-an-icon': {
    title: 'Click a control that has no usable text',
    goal: 'An icon, toolbar button or canvas widget is clicked, from a picture of it rather than from a coordinate, and the click is confirmed.',
    when: 'The target is a picture: a toolbar glyph, a logo, a checkbox drawn in a canvas, or a control whose label is an image or is unreadable at this size.',
    steps: [
      'computer_window {action:"find", title:"…"} then {action:"focus", handle} — the same first step as for a label: a capture behind another window can be taken but not clicked.',
      'Make the template: computer_screen {action:"screenshot", handle, path:"tmp/icons/save.png"}, then cut the control out of it with the shell or an image tool. A crop of a capture on this same screen is the best template there is — it scores 1.000 against itself.',
      'computer_locate {action:"image", template:"tmp/icons/save.png", handle} — look first, without clicking. Read "matches", the score, and the marked PNG: a match you have looked at is worth ten you have assumed.',
      'computer_locate {action:"image", template:"tmp/icons/save.png", handle, context:true} — the same call with the other channel on the same pixels: each match comes back with the text written inside it as nearbyText. This is what settles a score in the ambiguous band, because "0.87 and the label 保存 is on it" is a different fact from "0.87".',
      'computer_locate {action:"click_image", template:"tmp/icons/save.png", handle} — click it. It refuses when the picture is not on screen, so a miss costs nothing.',
      'computer_locate {action:"read", handle} or computer_screen {action:"screenshot", handle} — confirm the application reacted. The click only proves the pointer arrived.',
      'When the picture is not found: read "best". 0.6–0.85 means the shape is there but rendered differently — retry with imageScale:"auto", or crop the template from this screen instead of reusing one from elsewhere. Near 0.5 it is genuinely not on this screen, and the next step is computer_screen {action:"structure"} to see what is.',
    ],
    pitfalls: [
      'A template carries whatever was around the control when it was cut: crop tightly, or the match will be found on the background rather than on the icon, and the click will go to the centre of the crop.',
      'Identical icons in a list produce one match each, best first. Choosing between them is the caller\'s decision, and an index names one — picking index 0 without reading the list is how the wrong row gets clicked.',
      'A score of 1.000 means the pixels match, not that the control is the one you meant: two themes, two sizes or two similar glyphs can each match something. nearbyText is the cheap second opinion, and it is still only an opinion.',
      'Picture matching is blind to what a control does. It cannot tell an enabled button from a disabled one if they are drawn the same, and no amount of score will.',
      'A structure call narrowed by needles, objects or appearance costs exactly what the unnarrowed call costs: the work is done before the filter, so a filter is a way to get a smaller answer, never a cheaper one.',
    ],
  },

  'solidify-a-scenario-into-a-script': {
    title: 'Turn a sequence that works into a script',
    goal: 'A sequence that took several tries to get right runs again in one call, with the same guards and the same evidence it had the first time.',
    when: 'The same multi-step job has been done by hand twice, or is about to be.',
    steps: [
      'computer_script {action:"guide"} — read it once. The file shape, the whole API a script is handed, the limits and a worked example are there, and the API table is generated from the live tools so it cannot be out of date.',
      'Do the job once by hand, one tool call at a time, and keep the answers. The steps that worked and the checks that caught something are the script.',
      'computer_script {action:"run", source:"…"} — run the draft without saving it. An inline run writes a dot-prefixed file, imports it and deletes it, so trying costs nothing and leaves nothing.',
      'Fix and re-run until it works. An edited script is re-imported — the module cache is keyed on the file\'s timestamp — so a fix takes effect on the next run rather than on the next restart.',
      'computer_script {action:"save", name:"…", source:"…"} — put it in the library, with a `meta` block describing it and naming the arguments it takes.',
      'computer_script {action:"run", name:"…", args:{…}} — run it by name from then on. Every run returns the step log, the script\'s own logs and its return value.',
      'computer_script {action:"list"} and {action:"read"} before running a script you did not write in this session: reading returns the source without executing it.',
    ],
    pitfalls: [
      'One action is not a scenario. Wrapping click_text in a script adds a name to remember and nothing else.',
      'A script is code in this process, with this process\'s privileges: no sandbox, and the library directory is a naming rule rather than a boundary. Read before running, and keep the top level of the file to `meta` and a function — importing a module runs its top level.',
      'The limits are cooperative: 300 s and 200 steps by default, checked at every call. A script that only uses the API stops at the next boundary; a script that spins in its own loop cannot be stopped. Raise the limits per run when a scenario genuinely needs longer — the tray actions take tens of seconds each.',
      'A script that clicks an icon needs the icon file. Name the template path in `args` rather than hard-coding one that only existed in the working directory where it was written.',
      'A script cannot call computer_script, and `script` is not a namespace: nesting scripts would spend someone else\'s budget and someone else\'s deadline.',
      'Saving over a name replaces it. There is no history in the library — if a version matters, save it under a second name.',
    ],
  },

  'type-into-a-window': {
    title: 'Type into a specific window',
    goal: 'Text or a chord lands in the intended window and is confirmed.',
    when: 'A field has to be filled, or a shortcut sent, in an application the user named.',
    steps: [
      'computer_window {action:"find", title:"…"} then {action:"focus", handle} — and read "focused".',
      'computer_locate {action:"click_text", needle:"搜索", handle} — focus the field itself; keystrokes go to the focused control, which is not always the focused window\'s first field.',
      'computer_keyboard {action:"type", text:"…", handle} — the handle makes the action raise and verify the window before typing.',
      'computer_keyboard {action:"key", chord:"{ENTER}", handle} — one chord per call, so its effect can be checked before the next.',
      'computer_locate {action:"read", handle, region:…} — read the field back. Nothing in the keyboard path checks that the characters arrived.',
    ],
    pitfalls: [
      'Chinese text only travels through SendInput; the transport field in the result says which path ran, and a device path that refuses an unmapped character is expected rather than a fault.',
      'A chord such as ^a or %{F4} can be destructive in a window that was not identified. Verify the foreground window first.',
    ],
  },

  'see-what-is-on-screen': {
    title: 'Find out what is on screen',
    goal: 'Either the text or the picture, whichever answers the question, obtained in one capture.',
    when: 'You do not yet know what to do, or you need to confirm a state.',
    steps: [
      'computer_window {action:"windows"} — the cheapest way to learn which application is even in front, by title.',
      'If the question is about words: computer_locate {action:"read"} for a window, or {action:"find", needle} when you know what you are looking for. One capture each.',
      'If the question is about appearance or layout: computer_screen {action:"screenshot"} and read the image.',
      'Narrow the question when the answer is unclear: a region read at a larger scale beats a full screen for small text, and a window capture beats the whole desktop for clutter.',
    ],
    pitfalls: [
      'The recogniser returns horizontal boxes only: rotated text comes back as fragments. Use the image for anything rotated.',
      'A fresh capture is taken every call, so two calls a second apart can describe two different screens.',
    ],
  },

  'client-coordinates': {
    title: 'Act on a coordinate the application gave you',
    goal: 'A client coordinate — from a page\'s own layout, an accessibility API or a recording — becomes a click that lands correctly.',
    when: 'The application can tell you where something is relative to its content area, which is more precise than any OCR.',
    steps: [
      'computer_window {action:"find", title:"…"} — the handle is required for every step here.',
      'computer_window {action:"focus", handle} — the window must be in front for the click to be allowed at all.',
      'computer_window {action:"calibrate", handle, client, arrived} — with a known arrival, this is pure arithmetic and returns the offset. Without one, call it with the client point alone: it clicks the provisional position and returns the aim, and the application\'s report of where the click arrived becomes the "arrived" of the second call.',
      'computer_mouse {action:"click_client", handle, client, offset} — click it, with the measured offset when one was obtained.',
      'computer_screen {action:"screenshot", handle} — confirm the effect.',
    ],
    pitfalls: [
      'The default offset is the value measured on this machine for a browser; it is not a constant, and every window has its own.',
      'If the application never reports the arrival, a measurement failure and a broken input path look identical. Run computer_env {action:"verify_pointer"} to tell them apart.',
    ],
  },

  'diagnose-input-that-does-nothing': {
    title: 'The action reported success and nothing happened',
    goal: 'Name the cause: a dead device, a wrong coordinate, or a target that ignores synthetic input.',
    when: 'A click or a keystroke returned a success report and the application did not change.',
    steps: [
      'computer_env {action:"probe"} — where is the pointer, which window is in front, which transports exist. No pointer movement.',
      'computer_env {action:"verify_pointer"} — the canary. A negative verdict means the device accepts reports and the system ignores them, which also disables the virtual keyboard from now on.',
      'computer_env {action:"transports"} — the per-path detail and the exact commands that fix a missing one.',
      'computer_mouse {action:"click", x, y, transport:"sendinput"} — force the one path that always exists, to separate "the plugin reaches the window" from "the device is dead".',
      'computer_window {action:"foreground"} — if the window was not in front, the input went somewhere else entirely, and that is the whole answer.',
    ],
    pitfalls: [
      'The pointer canary moves the real pointer and is cached: running it changes what the automatic transport order will do for the rest of the process.',
      'A success report from a device transport is not evidence: only click checks that the pointer arrived, and nothing checks a keystroke.',
    ],
  },

  'drive-a-browser-form': {
    title: 'Fill in and submit a form in a browser',
    goal: 'A form is completed through the real UI, with each step confirmed before the next.',
    when: 'A page has to be driven as a user would, typically because it offers no API.',
    steps: [
      'computer_window {action:"find", title:"…"} then {action:"focus", handle}.',
      'For each field, in order: computer_locate {action:"click_text", needle:"<label>", handle} to focus it, then computer_keyboard {action:"type", text:"…", handle}, then read the region back to confirm.',
      'computer_keyboard {action:"key", chord:"{TAB}", handle} when a field\'s label is not on screen but the tab order is known.',
      'computer_locate {action:"find", needle:"提交", handle} — look before clicking: if more than one match comes back, choose deliberately rather than taking the first.',
      'computer_locate {action:"click_text", needle:"提交", handle} — then read the window again to see the response.',
    ],
    pitfalls: [
      'Do not type a password into a window whose identity was not confirmed by title and by a fresh capture.',
      'Submitting is irreversible from here: the plugin cannot undo a form post. Confirm the fields first.',
      'A page that re-renders invalidates coordinates: find the label again rather than reusing a coordinate from before the re-render.',
    ],
  },

  'use-a-tray-icon-menu': {
    title: 'Reach a command that only lives on a tray icon',
    goal: 'A command offered by an application\'s notification-area icon is chosen, having first been read.',
    when: 'The window will not close, the application is background-only, or the user asks for a tray command by name.',
    steps: [
      'computer_tray {action:"area"} — where the tray is and, crucially, whether the icons are folded behind the chevron. Nothing is clicked.',
      'computer_tray {action:"icons", name:"<application>"} — find the icon. A tray icon has no text, so it is found by hovering for a tooltip and, when there is none, by opening its menu: expect 20–30 seconds for a flyout of four icons.',
      'computer_tray {action:"menu", name:"<application>"} or {action:"menu", x, y} — read the items before choosing. This leaves the menu open and modal to that application.',
      'computer_tray {action:"invoke", name:"<application>", item:"<the item text>"} — choose it. An item that is not on the menu is refused, so read the failure\'s candidate list rather than retrying with a guess.',
      'computer_tray {action:"dismiss"} — fold the hidden icons away again and press Escape, so the tray is left as it was found.',
    ],
    pitfalls: [
      'The menu belongs to the application, so its items are that application\'s own commands and some of them quit it or disconnect it. Read the menu before choosing when the consequence is not obvious.',
      'The hidden-icons flyout is light-dismiss: it closes when anything else takes activation, including the Escape that closes a menu read. If a later step cannot find the icon, re-run area and look at overflowOpen rather than assuming the icon moved.',
      'A tray icon with no tooltip cannot be matched by name from its tooltip — its menu text is what identifies it, which is why a search for an application name may take a menu opening per icon.',
    ],
  },

  'install-the-virtual-hid-device': {
    title: 'Make the virtual HID device work',
    goal: 'The device transports become usable on a machine where only SendInput works today.',
    when: 'A target ignores synthetic input, or the user asks why the device paths are unavailable.',
    steps: [
      'computer_env {action:"probe"} — read the transport report first: the driver may simply not be installed.',
      'Build the client and the driver from the component directory: components/vhfkey/build.ps1, with the WDK in place.',
      'Install from a clean state: components/vhfkey/clean-install.ps1 — deleting the driver package first is what lets the old device nodes be removed; a plain reinstall accumulates two orphan nodes per attempt.',
      'Restart: an installed driver does not join the input stack until the machine reboots.',
      'computer_env {action:"verify_pointer"} — the only proof that the device actually moves something. This is what the whole component exists for.',
      'If it reports success for reports the system ignores, suspect the driver code and the staged binary before blaming the machine: docs/驱动方案-重启后恢复清单.md records that exact history.',
    ],
    pitfalls: [
      'These steps need an administrator, they change test signing in the boot configuration, and they need a restart. They are deliberately not tools: a plugin action cannot elevate, and a reboot is not something to trigger from a tool call.',
      'install.ps1 and iterate.ps1 still name binaries from before the component was renamed (vhfkeyctl.exe, vhfkey.inf). install-run.ps1 is the current entry point.',
    ],
  },
}
