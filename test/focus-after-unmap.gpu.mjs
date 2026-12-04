// Keyboard focus when the focused window goes away. The seat asks the focus
// policy ("window-unmapped") with whatever is under the pointer once the
// window is gone. Follow-pointer hands focus to that window even though the
// pointer never moved -- it was over it all along, just not focusing it
// (keyboard focus had been put on the other window explicitly, the way a
// launcher or a raise does). Click-to-focus leaves the desktop without a
// keyboard target until the next click.
//
// Run: npm run test:gpu

import { test } from "node:test";
import assert from "node:assert/strict";

import { setupCompositor, canRunGpu, loadDawn, pointerMotion, waitFor } from "./harness.mjs";

const skip = !canRunGpu() ? "needs GPU (no render node / dawn.node)"
  : (!loadDawn() ? "dawn.node not built" : false);

const LAYOUT = { masterFraction: 0.5, gap: 0 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One tiled window filling the output with the pointer parked on it, and a
// floating window (not under the pointer) holding keyboard focus -- put
// there explicitly, the way a launcher or a raise does. Then the floating
// window's client dies. Closing a floating window retiles nothing, so no
// repick happens: whatever moves keyboard focus afterwards is the
// window-unmapped decision. Returns the tiled window's id.
async function closeFocusedFloatAwayFromPointer(c) {
  const tiled = c.spawnClient(["--app-id", "tiled", "--title", "tiled"]);
  await tiled.ready;
  const float = c.spawnClient(["--app-id", "float", "--title", "float"]);
  await float.ready;
  await waitFor(c.query, (s) => s.windows.length === 2, { what: "2 windows" });
  let snap = c.query();
  const tiledId = snap.windows.find((w) => w.appId === "tiled").surfaceId;
  const floatId = snap.windows.find((w) => w.appId === "float").surfaceId;

  await c.state.wm.propose(floatId, { tiling: "floating" }, "user-input");
  const full = { x: 0, y: 0, width: c.dims.width, height: c.dims.height };
  snap = await waitFor(c.query, (s) => {
    const t = s.windows.find((w) => w.surfaceId === tiledId);
    const f = s.windows.find((w) => w.surfaceId === floatId);
    return t && f && c.state.wm.getWindowState(floatId)?.tiling === "floating"
      && t.rect.width === full.width && t.rect.height === full.height;
  }, { what: "tiled window fills the output, the other floats", timeoutMs: 4000 });

  // A point on the tiled window outside the floating window's rect.
  const fr = snap.windows.find((w) => w.surfaceId === floatId).rect;
  const px = fr.x > 20 ? 10 : Math.min(full.width - 10, fr.x + fr.width + 10);
  const py = 10;
  pointerMotion(c.addon, px, py);
  await waitFor(c.query, (s) => s.pointerFocus === tiledId,
    { what: "pointer over the tiled window" });
  // The pointer move's own focus decision (pointer-enter) is async; let it
  // land before the explicit focus below, or it lands after the close and
  // passes for the behavior under test.
  await sleep(300);
  c.state.seat.applyKeyboardFocus(floatId);
  await sleep(300);
  assert.equal(c.query().keyboardFocus, floatId,
    "keyboard focus stays on the floating window until it closes");

  float.child.kill("SIGKILL");
  await waitFor(c.query,
    (s) => !s.windows.some((w) => w.surfaceId === floatId),
    { what: "floating window gone", timeoutMs: 4000 });
  return tiledId;
}

test("follow-pointer: closing the focused window focuses the window under the pointer",
  { skip }, async () => {
    const c = await setupCompositor({
      layout: LAYOUT,
      focus: { policy: "follow-pointer", focusOnMap: false },
    });
    try {
      const tiledId = await closeFocusedFloatAwayFromPointer(c);
      await waitFor(c.query, (s) => s.keyboardFocus === tiledId,
        { what: "keyboard focus moves to the window under the pointer", timeoutMs: 3000 });
    } finally {
      await c.teardown();
    }
  });

test("click-to-focus: closing the focused window leaves no keyboard focus",
  { skip }, async () => {
    const c = await setupCompositor({
      layout: LAYOUT,
      focus: { policy: "click-to-focus", focusOnMap: false },
    });
    try {
      await closeFocusedFloatAwayFromPointer(c);
      // Give the policy dispatch time to land before asserting nothing moved.
      await sleep(300);
      assert.equal(c.query().keyboardFocus, null);
    } finally {
      await c.teardown();
    }
  });
