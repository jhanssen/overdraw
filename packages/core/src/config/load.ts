// Config resolution + loading.
//
// Resolution order:
//   1. An explicit `--config <path>` (or `--config=<path>`) CLI arg. If given,
//      that exact file must exist and load, else it is a hard error (a typo'd
//      --config must not silently fall through to defaults).
//   2. Otherwise XDG: $XDG_CONFIG_HOME/overdraw/ (or ~/.config/overdraw/),
//      probing config.{ts,cts,mts,js,cjs,mjs} in that order; first existing wins.
//   3. None found -> built-in defaults (overdraw runs with no config file).
//
// Config files are loaded with dynamic import(); Node 24 strips types from
// .ts/.cts/.mts natively (verified on the project's runtime), so no transpile
// step is needed. The default export is an OverdrawConfig object or a
// (sync/async) function returning one.

import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, isAbsolute, resolve as resolvePath } from "node:path";
import { pathToFileURL } from "node:url";

import type {
  ConfigExport, OverdrawConfig, PluginConfig, ResolvedConfig, ResolvedPlugin,
  RestartPolicy, WindowRule,
} from "./types.js";

const CONFIG_EXTS = ["ts", "cts", "mts", "js", "cjs", "mjs"] as const;
const RESTART_POLICIES: readonly RestartPolicy[] = ["on-failure", "never"];

const PLUGIN_DEFAULTS = { restart: "on-failure" as RestartPolicy, maxRestarts: 3, windowSeconds: 60 };

// Pull `--config <path>` / `--config=<path>` out of an argv-style array.
// Returns the path, or null if absent.
export function parseConfigArg(argv: readonly string[]): string | null {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--config") {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error("--config requires a path argument");
      }
      return next;
    }
    if (a.startsWith("--config=")) return a.slice("--config=".length);
  }
  return null;
}

// The XDG config directory for overdraw.
function xdgConfigDir(): string {
  const base = process.env.XDG_CONFIG_HOME;
  return base && base.length > 0 ? join(base, "overdraw") : join(homedir(), ".config", "overdraw");
}

// Find the config file to load, honoring an explicit --config path. Returns an
// absolute path, or null when no file is found and none was demanded.
export function resolveConfigPath(explicit: string | null): string | null {
  if (explicit !== null) {
    const abs = isAbsolute(explicit) ? explicit : resolvePath(process.cwd(), explicit);
    if (!existsSync(abs)) throw new Error(`config file not found: ${abs}`);
    return abs;
  }
  const dir = xdgConfigDir();
  for (const ext of CONFIG_EXTS) {
    const p = join(dir, `config.${ext}`);
    if (existsSync(p)) return p;
  }
  return null;
}

function fail(msg: string, path: string): never {
  throw new Error(`invalid config (${path}): ${msg}`);
}

// Validate + normalize a raw user config object into a ResolvedConfig.
function normalize(raw: unknown, path: string): ResolvedConfig {
  if (raw === null || typeof raw !== "object") {
    fail("default export must be an object (or a function returning one)", path);
  }
  const cfg = raw as OverdrawConfig;

  // output
  let output: ResolvedConfig["output"] = null;
  let card: string | null = null;
  let scale: number | null = null;
  if (cfg.output !== undefined) {
    const o = cfg.output;
    if (o === null || typeof o !== "object") fail("`output` must be an object", path);
    const w = o.width, h = o.height;
    if (w !== undefined || h !== undefined) {
      if (!Number.isInteger(w) || !Number.isInteger(h) || (w as number) <= 0 || (h as number) <= 0) {
        fail("`output.width`/`output.height` must be positive integers (both required together)", path);
      }
      output = { width: w as number, height: h as number };
    }
    if (o.card !== undefined) {
      if (typeof o.card !== "string" || o.card.length === 0) {
        fail("`output.card` must be a non-empty string", path);
      }
      card = o.card;
    }
    if (o.scale !== undefined) {
      if (typeof o.scale !== "number" || !Number.isFinite(o.scale) || o.scale <= 0) {
        fail("`output.scale` must be a positive number", path);
      }
      scale = o.scale;
    }
  }

  // Per-key overrides. Mapped to its own normalized record so the rest of
  // the runtime sees a stable shape (and rejects bogus user input early).
  const outputsByKey: ResolvedConfig["outputsByKey"] = {};
  if (cfg.output?.byKey !== undefined) {
    const m = cfg.output.byKey;
    if (m === null || typeof m !== "object") {
      fail("`output.byKey` must be an object", path);
    }
    for (const [key, raw] of Object.entries(m)) {
      if (typeof key !== "string" || key.length === 0) {
        fail("`output.byKey` keys must be non-empty strings", path);
      }
      if (raw === null || typeof raw !== "object") {
        fail(`\`output.byKey["${key}"]\` must be an object`, path);
      }
      const entry: { position?: { x: number; y: number }; scale?: number } = {};
      if (raw.position !== undefined) {
        const p = raw.position;
        if (p === null || typeof p !== "object"
            || !Number.isInteger((p as { x: unknown }).x)
            || !Number.isInteger((p as { y: unknown }).y)) {
          fail(`\`output.byKey["${key}"].position\` must be { x: int, y: int }`, path);
        }
        entry.position = { x: (p as { x: number }).x, y: (p as { y: number }).y };
      }
      if (raw.scale !== undefined) {
        if (typeof raw.scale !== "number" || !Number.isFinite(raw.scale) || raw.scale <= 0) {
          fail(`\`output.byKey["${key}"].scale\` must be a positive number`, path);
        }
        entry.scale = raw.scale;
      }
      outputsByKey[key] = entry;
    }
  }

  // Verbatim pass-through; the active focus plugin owns the schema.
  const focus: unknown = cfg.focus;
  // Verbatim pass-through; the active hotkey plugin owns the schema.
  const hotkeys: unknown = cfg.hotkeys;
  // Verbatim pass-through; the bundled decoration plugin owns the schema.
  const decoration: unknown = cfg.decoration;
  // Verbatim pass-through; the bundled layout plugin owns the schema.
  const layout: unknown = cfg.layout;
  const animations: unknown = cfg.animations;
  // Canvas opt-in: when set (any object), plugin-canvas replaces the
  // default workspace plugin and owns this slice's schema.
  const canvas: unknown = cfg.canvas;
  if (canvas !== undefined && (canvas === null || typeof canvas !== "object")) {
    fail("`canvas` must be an object", path);
  }
  // Verbatim pass-through to the bundled config-actions plugin. The
  // plugin validates the shape ({ [name: string]: function }) and
  // registers each entry into the action registry.
  const actions: unknown = cfg.actions;

  // plugins
  const plugins: ResolvedPlugin[] = [];
  if (cfg.plugins !== undefined) {
    if (!Array.isArray(cfg.plugins)) fail("`plugins` must be an array", path);
    cfg.plugins.forEach((p, i) => {
      if (p === null || typeof p !== "object") fail(`plugins[${i}] must be an object`, path);
      const raw = p as PluginConfig;
      if (typeof raw.module !== "string" || raw.module.length === 0) {
        fail(`plugins[${i}].module must be a non-empty string`, path);
      }
      if (raw.name !== undefined && (typeof raw.name !== "string" || raw.name.length === 0)) {
        fail(`plugins[${i}].name must be a non-empty string`, path);
      }
      if (raw.restart !== undefined && !RESTART_POLICIES.includes(raw.restart)) {
        fail(`plugins[${i}].restart must be one of ${RESTART_POLICIES.map((r) => `"${r}"`).join(", ")}`, path);
      }
      if (raw.maxRestarts !== undefined &&
          (!Number.isInteger(raw.maxRestarts) || raw.maxRestarts < 0)) {
        fail(`plugins[${i}].maxRestarts must be a non-negative integer`, path);
      }
      if (raw.windowSeconds !== undefined &&
          (!Number.isFinite(raw.windowSeconds) || raw.windowSeconds <= 0)) {
        fail(`plugins[${i}].windowSeconds must be a positive number`, path);
      }
      plugins.push({
        module: raw.module,
        name: raw.name ?? raw.module,
        restart: raw.restart ?? PLUGIN_DEFAULTS.restart,
        maxRestarts: raw.maxRestarts ?? PLUGIN_DEFAULTS.maxRestarts,
        windowSeconds: raw.windowSeconds ?? PLUGIN_DEFAULTS.windowSeconds,
        bundled: false,   // user-config plugins are never bundled
        raw,
      });
    });
  }

  // xwayland (all fields optional). Default displayNumber = 50 (well outside
  // the typical 0-9 range used by primary sessions); explicit null opts into
  // Xwayland's autopick from :0 upward.
  let xwayland: ResolvedConfig["xwayland"] =
    { enabled: false, terminate: false, xwaylandPath: null, displayNumber: 50, scale: 0,
      selectionRequiresFocus: true };
  if (cfg.xwayland !== undefined) {
    const x = cfg.xwayland;
    if (x === null || typeof x !== "object") fail("`xwayland` must be an object", path);
    if (x.enabled !== undefined && typeof x.enabled !== "boolean") {
      fail("`xwayland.enabled` must be a boolean", path);
    }
    if (x.terminate !== undefined && typeof x.terminate !== "boolean") {
      fail("`xwayland.terminate` must be a boolean", path);
    }
    if (x.xwaylandPath !== undefined
        && (typeof x.xwaylandPath !== "string" || x.xwaylandPath.length === 0)) {
      fail("`xwayland.xwaylandPath` must be a non-empty string", path);
    }
    if (x.displayNumber !== undefined && x.displayNumber !== null
        && (!Number.isInteger(x.displayNumber) || (x.displayNumber as number) < 0
            || (x.displayNumber as number) > 65535)) {
      fail("`xwayland.displayNumber` must be a non-negative integer (or null for autopick)", path);
    }
    if (x.scale !== undefined
        && (typeof x.scale !== "number" || !Number.isFinite(x.scale)
            || (x.scale as number) < 0 || (x.scale as number) > 3
            || ((x.scale as number) > 0 && (x.scale as number) < 1))) {
      fail("`xwayland.scale` must be 0 (auto) or a number in 1..3 (fractional allowed)", path);
    }
    if (x.selectionRequiresFocus !== undefined && typeof x.selectionRequiresFocus !== "boolean") {
      fail("`xwayland.selectionRequiresFocus` must be a boolean", path);
    }
    xwayland = {
      enabled: x.enabled ?? false,
      terminate: x.terminate ?? false,
      xwaylandPath: x.xwaylandPath ?? null,
      displayNumber: x.displayNumber === undefined ? 50 : x.displayNumber,
      scale: x.scale ?? 0,
      selectionRequiresFocus: x.selectionRequiresFocus ?? true,
    };
  }

  // autostart (exec-once). Bare strings run through `sh -c` (shell parsing);
  // { command, args } execs directly.
  const autostart: { command: string; args: string[] }[] = [];
  if (cfg.autostart !== undefined) {
    if (!Array.isArray(cfg.autostart)) fail("`autostart` must be an array", path);
    for (const e of cfg.autostart) {
      if (typeof e === "string") {
        if (e.length === 0) fail("`autostart` entries must be non-empty strings", path);
        autostart.push({ command: "sh", args: ["-c", e] });
      } else if (e !== null && typeof e === "object"
          && typeof (e as { command?: unknown }).command === "string"
          && (e as { command: string }).command.length > 0) {
        const o = e as { command: string; args?: unknown };
        const args = Array.isArray(o.args)
          ? o.args.filter((a): a is string => typeof a === "string") : [];
        autostart.push({ command: o.command, args });
      } else {
        fail("`autostart` entries must be a non-empty string or { command, args }", path);
      }
    }
  }

  // cursor. `hardware` defaults to true (use each KMS output's cursor
  // plane when present); false is the software-compositing escape hatch.
  let cursor: ResolvedConfig["cursor"] = { hardware: true };
  if (cfg.cursor !== undefined) {
    const c = cfg.cursor;
    if (c === null || typeof c !== "object") fail("`cursor` must be an object", path);
    if (c.hardware !== undefined && typeof c.hardware !== "boolean") {
      fail("`cursor.hardware` must be a boolean", path);
    }
    cursor = { hardware: c.hardware ?? true };
  }

  // directScanout: boolean gate, default true.
  let directScanout = true;
  if (cfg.directScanout !== undefined) {
    if (typeof cfg.directScanout !== "boolean") {
      fail("`directScanout` must be a boolean", path);
    }
    directScanout = cfg.directScanout;
  }

  // windowRules: structural array guarantee here; the bundled in-thread
  // window-rules plugin owns the per-rule schema (regex compilation, match /
  // float / apply shape) and validates each entry at init. Verbatim
  // pass-through preserves the predicate / apply function references (the
  // plugin is in-thread, so they survive).
  let windowRules: WindowRule[] = [];
  if (cfg.windowRules !== undefined) {
    if (!Array.isArray(cfg.windowRules)) fail("`windowRules` must be an array", path);
    windowRules = cfg.windowRules as WindowRule[];
  }

  return {
    output, card, scale, outputsByKey,
    focus, hotkeys, decoration, layout, animations, canvas, actions, plugins, xwayland, autostart,
    windowRules, cursor, directScanout,
    sourcePath: path,
  };
}

// Resolve, import, and normalize the config. `explicit` is the --config path (or
// null). Returns defaults when no config file exists and none was demanded.
export async function loadConfig(explicit: string | null): Promise<ResolvedConfig> {
  const path = resolveConfigPath(explicit);
  if (path === null) {
    // Built-in defaults: an empty config through normalize, so the default
    // shape has exactly one source of truth.
    return { ...normalize({}, "(built-in defaults)"), sourcePath: null };
  }
  // Node's ESM registry caches by full URL, so a bare file URL would return
  // the first evaluation forever. Keying a query param to the file's
  // mtime+size makes a re-call after an edit re-evaluate the file (config
  // hot-reload). Limitation: modules the config file itself imports stay
  // cached; only the top-level file is re-evaluated.
  const url = pathToFileURL(path);
  const st = statSync(path);
  url.searchParams.set("v", `${st.mtimeMs}-${st.size}`);
  const mod = (await import(url.href)) as { default?: ConfigExport };
  if (mod.default === undefined) fail("file has no default export", path);
  let value: unknown = mod.default;
  if (typeof value === "function") {
    value = await (value as () => OverdrawConfig | Promise<OverdrawConfig>)();
  }
  return normalize(value, path);
}
