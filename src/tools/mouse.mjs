/**
 * `computer_mouse` — moving the real pointer and pressing its buttons.
 *
 * The guard rails are the point of this tool: the pointer is moved first and its arrival is
 * confirmed, and a click aimed at a window is withheld unless that window is in front and owns the
 * point. A click always "succeeds"; only the guard decides whether it succeeded *there*.
 *
 * @module computer-use/tools/mouse
 */
import { CWD_PROPERTY, TRANSPORT_PROPERTY, defineFamilyTool } from './shared.mjs'

export const MOUSE_TOOL_NAME = 'computer_mouse'

/** Every action this family exposes, in dispatch order. */
export const MOUSE_ACTIONS = ['move', 'click', 'click_client', 'drag', 'scroll', 'scroll_to']

/** Which buttons a click can name. */
const BUTTONS = ['left', 'right', 'middle']

export function createMouseTool(actions) {
  return defineFamilyTool({
    name: MOUSE_TOOL_NAME,
    actions: MOUSE_ACTIONS,
    extraProperties: {
      x: { type: 'number', description: 'move / click / drag: screen x in pixels.' },
      y: { type: 'number', description: 'move / click / drag: screen y in pixels.' },
      handle: {
        type: 'string',
        description:
          'click / click_client / drag: the window this action is meant for. With it the window is raised and verified first, and the action is withheld when it is not in front or does not own the point.',
      },
      client: {
        type: 'object',
        additionalProperties: true,
        description: 'click_client: the position in the window\'s client coordinates, as {x,y}. Not a screen coordinate.',
      },
      offset: {
        type: 'object',
        additionalProperties: true,
        description:
          'click_client: content offset override, as {x,y}. Defaults to the value measured on this machine for a browser; computer_window {action:"calibrate"} measures it per window.',
      },
      button: { type: 'string', enum: BUTTONS, description: 'click / click_client: which button. Default "left".' },
      gapMs: {
        type: 'number',
        description:
          'click / click_client: milliseconds between the button press and the release, each sent as its own input call. Default 60, because a control that hit-tests on the release needs the two separated in time. -1 sends the pair in one batch, which is what a target verified to ignore the gap wants.',
      },
      count: { type: 'number', description: 'click / click_client: how many clicks. Default 1.' },
      double: {
        type: 'boolean',
        description:
          'click / click_client: send a real double-click rather than two separate clicks, which a target may not pair up.',
      },
      from: {
        type: 'object',
        additionalProperties: true,
        description:
          'drag: where the button goes down, as {x,y} in screen pixels. Omitted means "wherever the pointer is now" — but give it whenever you know, because a press at the pointer\'s stale position is a drag that starts somewhere you did not choose.',
      },
      fromClient: {
        type: 'object',
        additionalProperties: true,
        description: 'drag: the press point in the window\'s client coordinates, as {x,y}. Requires "handle". Same relationship to "from" that click_client has to click.',
      },
      toClient: {
        type: 'object',
        additionalProperties: true,
        description: 'drag: the release point in the window\'s client coordinates, as {x,y}. Requires "handle"; replaces "x"/"y".',
      },
      steps: {
        type: 'number',
        description:
          'drag: how many waypoints the path is cut into, 1..200. Default about 20. The pointer is moved through every one of them: an application that tracks a drag reads the path, and a press and a release at two points with nothing between is a stray click to it.',
      },
      stepMs: {
        type: 'number',
        description: 'drag: milliseconds between waypoints, 0..2000. Default 12. A slow drag is what an application that samples the pointer needs.',
      },
      durationMs: {
        type: 'number',
        description: 'drag: how long the travel should take in total, 0..60000 ms. When both are given, "steps" decides how finely the path is cut and this decides how long it takes.',
      },
      notches: {
        type: 'number',
        description: 'scroll: how many notches; positive scrolls away from the user. Required.',
      },
      at: {
        type: 'object',
        additionalProperties: true,
        description: 'scroll: move the pointer here first, as {x,y}, so the scroll lands in the window you mean.',
      },
      needle: {
        type: ['string', 'array'],
        items: { type: 'string' },
        description: 'scroll_to: the text to look for, or several strings at once.',
      },
      template: {
        type: 'string',
        description: 'scroll_to: the picture to look for, as a PNG file, for a target with no text.',
      },
      region: {
        type: ['string', 'object'],
        additionalProperties: true,
        description: 'scroll_to: the screen rectangle to watch and search, as "x,y,width,height" or {x,y,width,height}. Give it, or a handle.',
      },
      step: {
        type: 'number',
        description: 'scroll_to: wheel notches per step; positive is away from the user. Default -1, toward the end of a list.',
      },
      maxSteps: {
        type: 'number',
        description: 'scroll_to: steps at most. Default 12, ceiling 60; each costs a capture and a recognition.',
      },
      noChangePixels: {
        type: 'number',
        description: 'scroll_to: pixels that may differ between two frames before the rectangle counts as moved. Default 16.',
      },
      minScore: {
        type: 'number',
        description: 'scroll_to template: correlation a match must reach, 0..1. Default 0.85.',
      },
      imageScale: {
        type: ['number', 'string', 'array'],
        items: { type: 'number' },
        description: 'scroll_to template: how much larger the picture may be on screen than the template, or "auto".',
      },
      mark: {
        type: 'boolean',
        description: 'scroll_to template: also write the hit frame with the matches outlined. Default true.',
      },
      engine: {
        type: 'string',
        enum: ['auto', 'local', 'winrt'],
        description: 'scroll_to needle: which recogniser reads the frames. "auto" prefers the installed engine; "winrt" is the one Windows ships, which reads some frames the other reports as noise.',
      },
      exact: {
        type: 'boolean',
        description: 'scroll_to needle: require a whole line to equal the needle instead of containing it. Default false.',
      },
      transport: TRANSPORT_PROPERTY,
      cwd: CWD_PROPERTY,
    },
    handlers: actions,
  })
}
