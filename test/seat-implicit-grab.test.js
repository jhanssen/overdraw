// Implicit pointer grab, GPU-free: a button press on a client surface pins
// wl_pointer focus to that surface until the last button is released.
//
// Two toplevels from different clients are stacked vertically: A on top
// (y 0..100), B below (y 100..200). The seat runs for real (makeSeat +
// handleInput); only the WM's hit-test and the event senders are stubbed.

import { test } from "node:test";
import assert from "node:assert/strict";

import makeSeat from "../packages/core/dist/protocols/wl_seat.js";

const BTN_LEFT = 0x110;
const BTN_RIGHT = 0x111;

let nextId = 0;
function res(name, clientId) {
  return { __resource: `${name}#${nextId++}`, __client: clientId, interfaceName: name,
    version: 5, destroyed: false };
}

function setup() {
  const sent = [];
  const spy = (kind) => (...args) => sent.push([kind, ...args]);
  const dispatched = [];
  const driver = { dispatch(inputs) { dispatched.push(inputs); }, settled: async () => {} };
  const windows = [];
  const ctx = {
    events: {
      wl_seat: { send_capabilities() {}, send_name() {} },
      wl_keyboard: {},
      wl_pointer: {
        send_enter: spy("enter"), send_leave: spy("leave"),
        send_motion: spy("motion"), send_button: spy("button"),
        send_frame() {},
      },
    },
    addon: { clientId: (r) => r.__client, keymapInfo: () => null },
    state: {
      serial: (() => { let s = 1; return () => s++; })(),
      surfaces: new Map(),
      surfacesById: new Map(),
      compositor: {},
      wm: {
        // Topmost first; accept() gates each candidate like the real WM.
        windowAt(x, y, accept) {
          for (const w of windows) {
            const r = w.rect;
            if (x < r.x || x >= r.x + r.width || y < r.y || y >= r.y + r.height) continue;
            if (!accept || accept(w)) return w;
          }
          return null;
        },
        anchoredFullscreenAt: () => null,
        raiseWindow() {},
        getSnapshot: () => null,
      },
    },
  };
  const handler = makeSeat(ctx, driver);
  const seat = ctx.state.seat;

  function addWindow(id, clientId, rect) {
    const resource = res("wl_surface", clientId);
    const rec = { id, resource, committed: {}, hasContent: true, xdgSurface: null };
    ctx.state.surfaces.set(resource, rec);
    ctx.state.surfacesById.set(id, rec);
    windows.push({ surfaceId: id, surfaceRec: rec, rect, stackTier: 0,
      windowState: { sizeMode: "none" } });
    const pointer = res("wl_pointer", clientId);
    handler.get_pointer(res("wl_seat", clientId), pointer);
    return { rec, pointer };
  }

  const a = addWindow(1, 100, { x: 0, y: 0, width: 100, height: 100 });
  const b = addWindow(2, 200, { x: 0, y: 100, width: 100, height: 100 });
  const move = (x, y) => seat.handleInput({ type: "pointerMotion", x, y, time: 1 });
  const button = (btn, pressed) =>
    seat.handleInput({ type: "pointerButton", button: btn, pressed, time: 1 });
  const ofKind = (kind) => sent.filter((e) => e[0] === kind);
  return { seat, sent, dispatched, windows, a, b, move, button, ofKind };
}

test("press-drag-release across surfaces keeps focus on the pressed surface", () => {
  const s = setup();
  s.move(50, 50);
  assert.equal(s.seat.focus.surfaceId, 1);
  s.button(BTN_LEFT, true);
  s.sent.length = 0;

  // Drag down over B: motion stays on A, in A's local coords (out of bounds).
  s.move(50, 150);
  assert.equal(s.seat.focus.surfaceId, 1);
  assert.deepEqual(s.ofKind("enter"), []);
  assert.deepEqual(s.ofKind("leave"), []);
  const motions = s.ofKind("motion");
  assert.equal(motions.length, 1);
  assert.equal(motions[0][1], s.a.pointer);
  assert.deepEqual(motions[0].slice(3), [50, 150]);

  // Release over B: the release goes to A, then focus moves to B.
  s.sent.length = 0;
  s.button(BTN_LEFT, false);
  assert.deepEqual(s.sent.map((e) => [e[0], e[1]]), [
    ["button", s.a.pointer],
    ["leave", s.a.pointer],
    ["enter", s.b.pointer],
  ]);
  assert.equal(s.ofKind("button")[0][5], 0, "released state");
  const enter = s.ofKind("enter")[0];
  assert.deepEqual(enter.slice(4), [50, 50], "enter at B-local coords");
  assert.equal(s.seat.focus.surfaceId, 2);
});

test("grab end hands focus to the surface under the pointer as a pointer-enter", () => {
  const s = setup();
  s.move(50, 50);
  s.button(BTN_LEFT, true);
  s.move(50, 150);
  s.dispatched.length = 0;
  s.button(BTN_LEFT, false);
  const enters = s.dispatched.filter((d) => d.reason === "pointer-enter");
  assert.equal(enters.length, 1);
  assert.equal(enters[0].trigger, 2);
});

test("no focus-policy dispatch while dragging over another surface", () => {
  const s = setup();
  s.move(50, 50);
  s.button(BTN_LEFT, true);
  s.dispatched.length = 0;
  s.move(50, 150);
  s.move(50, 160);
  assert.deepEqual(s.dispatched.filter((d) => d.reason === "pointer-enter"), []);
});

test("releasing over the pressed surface sends no extra leave/enter", () => {
  const s = setup();
  s.move(50, 50);
  s.button(BTN_LEFT, true);
  s.move(50, 150);
  s.move(60, 60);
  s.sent.length = 0;
  s.button(BTN_LEFT, false);
  assert.deepEqual(s.sent.map((e) => e[0]), ["button"]);
  assert.equal(s.seat.focus.surfaceId, 1);
});

test("the grab holds until the LAST button is released", () => {
  const s = setup();
  s.move(50, 50);
  s.button(BTN_LEFT, true);
  s.button(BTN_RIGHT, true);
  s.move(50, 150);
  s.button(BTN_LEFT, false);
  assert.equal(s.seat.focus.surfaceId, 1, "one button still held");
  s.sent.length = 0;
  s.move(50, 155);
  assert.equal(s.ofKind("motion")[0][1], s.a.pointer);
  s.button(BTN_RIGHT, false);
  assert.equal(s.seat.focus.surfaceId, 2);
});

test("without a held button, motion across surfaces moves the focus", () => {
  const s = setup();
  s.move(50, 50);
  s.sent.length = 0;
  s.move(50, 150);
  assert.deepEqual(s.sent.map((e) => [e[0], e[1]]), [
    ["leave", s.a.pointer],
    ["enter", s.b.pointer],
  ]);
});

test("a repick during the grab keeps the focus on the pressed surface", () => {
  const s = setup();
  s.move(50, 50);
  s.button(BTN_LEFT, true);
  s.move(50, 150);
  s.sent.length = 0;
  s.seat.repickPointer();
  assert.equal(s.seat.focus.surfaceId, 1);
  assert.deepEqual(s.ofKind("leave"), []);
  assert.deepEqual(s.ofKind("enter"), []);
});

test("the grab lapses when the pressed surface's focus is cleared", () => {
  const s = setup();
  s.move(50, 50);
  s.button(BTN_LEFT, true);
  s.seat.clearFocusForSurface(1);
  s.a.rec.resource.destroyed = true;
  s.windows.shift();
  s.sent.length = 0;
  s.move(50, 150);
  assert.equal(s.seat.focus.surfaceId, 2);
  assert.equal(s.ofKind("enter")[0][1], s.b.pointer);
});

test("a press after a lapsed grab arms a fresh grab on the new surface", () => {
  const s = setup();
  s.move(50, 50);
  s.button(BTN_LEFT, true);
  // A DnD drag takes the pointer (drops focus); its release ends the drag.
  s.seat.beginDrag({ onMotion() {}, onButton() {} });
  s.button(BTN_LEFT, false);
  s.seat.endDrag();
  s.move(50, 150);
  assert.equal(s.seat.focus.surfaceId, 2);
  s.button(BTN_LEFT, true);
  s.sent.length = 0;
  s.move(50, 50);
  assert.equal(s.seat.focus.surfaceId, 2, "grabbed by B, not the stale A");
  assert.equal(s.ofKind("motion")[0][1], s.b.pointer);
  assert.deepEqual(s.ofKind("motion")[0].slice(3), [50, -50]);
});
