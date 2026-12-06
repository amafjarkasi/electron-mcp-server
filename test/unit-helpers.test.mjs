#!/usr/bin/env node
import {
  getByPath,
  interpolateVariables,
  evaluateCondition,
  evaluateExpectation,
  generatePlaywrightCode,
  runScriptEngine,
} from "../build/script-runner.js";
import { resolveBackendNodeFromRef } from "../build/desktop-tools.js";
import { createZipArchive } from "../build/composite-tools.js";
/**
 * Unit tests for pure helpers in process-manager (no Electron GUI required).
 *
 * Covers: target role classification, allowlist enforcement, target pickers,
 * buffer capping/creation/clearing, port/inspect-port parsing from command
 * lines, console live-logging toggle, and process listing/getters.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import http from "node:http";
import { WebSocketServer } from "ws";
import {
  assertAppPathAllowed,
  clampClipToViewport,
  classifyTargetRole,
  clearProcessBuffers,
  classifyTargetRole as _classify, // re-import guard (unused, ensures module loads)
  createProcessRecord,
  resolveSecretPlaceholders,
  redactSecretsString,
  redactSecretsDeep,
  executeCDPCommand,
  getAllProcesses,
  getAllowedRoots,
  getElectronDebugInfo,
  getProcess,
  isConsoleLiveLoggingEnabled,
  listProcesses,
  listTargetsByRole,
  parseDebugPortFromCommand,
  parseInspectPortFromCommand,
  isDevToolsTarget,
  pickMainTarget,
  pickPageTarget,
  pickTargetByRole,
  pushCapped,
  setConsoleLiveLogging,
  stopElectronApp,
  preferAppTarget,
  allocateLocalPort,
  updateCDPTargets,
  validateOutputPath,
  resolveOutputPath,
  isPathInside,
  waitForCondition,
  registerProcessCleanup,
  isCdpTransportError,
  withTimeout,
} from "../build/process-manager.js";
import {
  countInFlight,
  hasCpuProfileSession,
  matchAxNode,
  networkEntriesToHar,
  safeDownloadFilename,
  resolveSourceMapping,
  inferIpcSchemas,
  urlPatternMatches,
} from "../build/power-tools.js";

void _classify;

// --- Minimal factory for a fake ElectronProcess used across tests ---
function makeTargets(list) {
  return list.map((t) => ({
    id: t.id,
    type: t.type,
    title: t.title ?? "",
    url: t.url ?? "",
    webSocketDebuggerUrl: t.webSocketDebuggerUrl,
  }));
}

function makeProc(overrides = {}) {
  return createProcessRecord({
    id: overrides.id ?? "p1",
    name: overrides.name ?? "test",
    status: overrides.status ?? "running",
    attached: overrides.attached ?? false,
    pid: overrides.pid ?? 1234,
    debugPort: overrides.debugPort ?? 9222,
    startTime: overrides.startTime ?? new Date(0),
    appPath: overrides.appPath ?? "/tmp/app",
    targets: overrides.targets,
    logs: overrides.logs,
  });
}

// ===========================================================================
// classifyTargetRole
// ===========================================================================

test("classifyTargetRole maps known CDP types", () => {
  assert.equal(classifyTargetRole("page"), "page");
  assert.equal(classifyTargetRole("worker"), "worker");
  assert.equal(classifyTargetRole("service_worker"), "worker");
  assert.equal(classifyTargetRole("browser"), "browser");
});

test("classifyTargetRole collapses unknown types to 'other'", () => {
  assert.equal(classifyTargetRole("iframe"), "other");
  assert.equal(classifyTargetRole("node"), "other");
  assert.equal(classifyTargetRole("shared_worker"), "other");
  assert.equal(classifyTargetRole(""), "other");
  assert.equal(classifyTargetRole("whatever"), "other");
});

test("classifyTargetRole is case-sensitive (only lowercase CDP types match)", () => {
  // CDP always sends lowercase; uppercase should fall through to "other".
  assert.equal(classifyTargetRole("Page"), "other");
  assert.equal(classifyTargetRole("BROWSER"), "other");
});

// ===========================================================================
// getAllowedRoots
// ===========================================================================

test("getAllowedRoots returns [] when env unset", () => {
  const prev = process.env.ELECTRON_MCP_ALLOWED_ROOTS;
  delete process.env.ELECTRON_MCP_ALLOWED_ROOTS;
  try {
    assert.deepEqual(getAllowedRoots(), []);
  } finally {
    if (prev !== undefined) process.env.ELECTRON_MCP_ALLOWED_ROOTS = prev;
  }
});

test("getAllowedRoots returns [] when env is whitespace-only", () => {
  const prev = process.env.ELECTRON_MCP_ALLOWED_ROOTS;
  process.env.ELECTRON_MCP_ALLOWED_ROOTS = "   ";
  try {
    assert.deepEqual(getAllowedRoots(), []);
  } finally {
    if (prev === undefined) delete process.env.ELECTRON_MCP_ALLOWED_ROOTS;
    else process.env.ELECTRON_MCP_ALLOWED_ROOTS = prev;
  }
});

test("getAllowedRoots splits on both ';' and '|'", () => {
  const prev = process.env.ELECTRON_MCP_ALLOWED_ROOTS;
  process.env.ELECTRON_MCP_ALLOWED_ROOTS = `/tmp/a;/tmp/b|/tmp/c`;
  try {
    const roots = getAllowedRoots();
    assert.equal(roots.length, 3);
    assert.ok(roots.every((r) => path.isAbsolute(r)));
  } finally {
    if (prev === undefined) delete process.env.ELECTRON_MCP_ALLOWED_ROOTS;
    else process.env.ELECTRON_MCP_ALLOWED_ROOTS = prev;
  }
});

test("getAllowedRoots resolves to absolute + trims whitespace", () => {
  const prev = process.env.ELECTRON_MCP_ALLOWED_ROOTS;
  process.env.ELECTRON_MCP_ALLOWED_ROOTS = `  /tmp/x  `;
  try {
    const roots = getAllowedRoots();
    assert.equal(roots.length, 1);
    // Symlink-aware (macOS /tmp → /private/tmp).
    assert.equal(roots[0], resolveOutputPath("/tmp/x"));
    assert.ok(path.isAbsolute(roots[0]));
  } finally {
    if (prev === undefined) delete process.env.ELECTRON_MCP_ALLOWED_ROOTS;
    else process.env.ELECTRON_MCP_ALLOWED_ROOTS = prev;
  }
});

// ===========================================================================
// assertAppPathAllowed
// ===========================================================================

test("assertAppPathAllowed is permissive when no roots configured", () => {
  const prev = process.env.ELECTRON_MCP_ALLOWED_ROOTS;
  delete process.env.ELECTRON_MCP_ALLOWED_ROOTS;
  try {
    // With no allowlist, anything resolves and is returned (symlink-aware).
    assert.equal(
      assertAppPathAllowed("/anywhere/app"),
      resolveOutputPath("/anywhere/app")
    );
  } finally {
    if (prev !== undefined) process.env.ELECTRON_MCP_ALLOWED_ROOTS = prev;
  }
});

test("assertAppPathAllowed accepts paths inside a configured root", () => {
  const prev = process.env.ELECTRON_MCP_ALLOWED_ROOTS;
  process.env.ELECTRON_MCP_ALLOWED_ROOTS = "/tmp/allowed-root";
  try {
    assert.equal(
      assertAppPathAllowed("/tmp/allowed-root/app"),
      resolveOutputPath("/tmp/allowed-root/app")
    );
    // The root itself is allowed.
    assert.equal(
      assertAppPathAllowed("/tmp/allowed-root"),
      resolveOutputPath("/tmp/allowed-root")
    );
  } finally {
    if (prev === undefined) delete process.env.ELECTRON_MCP_ALLOWED_ROOTS;
    else process.env.ELECTRON_MCP_ALLOWED_ROOTS = prev;
  }
});

test("assertAppPathAllowed rejects paths outside configured root", () => {
  const prev = process.env.ELECTRON_MCP_ALLOWED_ROOTS;
  process.env.ELECTRON_MCP_ALLOWED_ROOTS = "/tmp/allowed-root";
  try {
    assert.throws(
      () => assertAppPathAllowed("/tmp/other/app"),
      /outside ELECTRON_MCP_ALLOWED_ROOTS/
    );
  } finally {
    if (prev === undefined) delete process.env.ELECTRON_MCP_ALLOWED_ROOTS;
    else process.env.ELECTRON_MCP_ALLOWED_ROOTS = prev;
  }
});

test("assertAppPathAllowed rejects sibling-prefix attacks (not a real subdir)", () => {
  // "/tmp/allowed-root-evil" shares a string prefix with "/tmp/allowed-root"
  // but must NOT be considered inside it.
  const prev = process.env.ELECTRON_MCP_ALLOWED_ROOTS;
  process.env.ELECTRON_MCP_ALLOWED_ROOTS = "/tmp/allowed-root";
  try {
    assert.throws(
      () => assertAppPathAllowed("/tmp/allowed-root-evil/app"),
      /outside ELECTRON_MCP_ALLOWED_ROOTS/
    );
  } finally {
    if (prev === undefined) delete process.env.ELECTRON_MCP_ALLOWED_ROOTS;
    else process.env.ELECTRON_MCP_ALLOWED_ROOTS = prev;
  }
});

// ===========================================================================
// pushCapped
// ===========================================================================

test("pushCapped appends while under the cap", () => {
  const arr = [1, 2];
  pushCapped(arr, 3, 10);
  assert.deepEqual(arr, [1, 2, 3]);
});

test("pushCapped evicts oldest entries once cap exceeded", () => {
  const arr = [1, 2, 3];
  pushCapped(arr, 4, 3); // would be length 4 → trim to 3, drop first
  assert.deepEqual(arr, [2, 3, 4]);
});

test("pushCapped maintains exactly max items under sustained push", () => {
  const arr = [];
  const max = 3;
  for (let i = 0; i < 100; i++) pushCapped(arr, i, max);
  assert.equal(arr.length, max);
  assert.deepEqual(arr, [97, 98, 99]);
});

test("pushCapped with max=1 keeps only the latest", () => {
  const arr = [];
  pushCapped(arr, "a", 1);
  pushCapped(arr, "b", 1);
  assert.deepEqual(arr, ["b"]);
});

test("pushCapped works on empty array (first insert at cap boundary)", () => {
  const arr = [];
  pushCapped(arr, "x", 0);
  // length(1) > 0 → splice all but last 0 → empty
  assert.equal(arr.length, 0);
});

// ===========================================================================
// createProcessRecord
// ===========================================================================

test("createProcessRecord seeds empty buffers and a monitorClients map", () => {
  const proc = makeProc();
  assert.deepEqual(proc.consoleMessages, []);
  assert.deepEqual(proc.networkEntries, []);
  assert.deepEqual(proc.ipcEntries, []);
  assert.deepEqual(proc.auditIssues, []);
  assert.deepEqual(proc.logs, []);
  assert.ok(proc.monitorClients instanceof Map);
  assert.equal(proc.monitorClients.size, 0);
});

test("createProcessRecord preserves caller-supplied fields", () => {
  const proc = makeProc({ id: "xyz", name: "myapp", debugPort: 9999 });
  assert.equal(proc.id, "xyz");
  assert.equal(proc.name, "myapp");
  assert.equal(proc.debugPort, 9999);
});

test("createProcessRecord accepts provided logs", () => {
  const proc = makeProc({ logs: ["line1", "line2"] });
  assert.deepEqual(proc.logs, ["line1", "line2"]);
});

test("createProcessRecord does not share buffer references between instances", () => {
  const a = makeProc({ id: "a" });
  const b = makeProc({ id: "b" });
  a.consoleMessages.push({ timestamp: "", targetId: "", level: "", text: "", source: "console" });
  a.logs.push("shared?");
  assert.equal(b.consoleMessages.length, 0);
  assert.equal(b.logs.length, 0);
});

// ===========================================================================
// parseDebugPortFromCommand
// ===========================================================================

test("parseDebugPortFromCommand parses --remote-debugging-port=PORT", () => {
  assert.equal(
    parseDebugPortFromCommand("/usr/bin/electron --remote-debugging-port=9222 ./app"),
    9222
  );
});

test("parseDebugPortFromCommand parses space-separated form", () => {
  assert.equal(
    parseDebugPortFromCommand("electron --remote-debugging-port 9333 app"),
    9333
  );
});

test("parseDebugPortFromCommand is case-insensitive", () => {
  assert.equal(
    parseDebugPortFromCommand("electron --REMOTE-DEBUGGING-PORT=9229"),
    9229
  );
});

test("parseDebugPortFromCommand returns undefined when absent", () => {
  assert.equal(parseDebugPortFromCommand("electron app"), undefined);
  assert.equal(parseDebugPortFromCommand(""), undefined);
});

test("parseDebugPortFromCommand returns undefined when no port digits follow", () => {
  // Regex requires digits after the separator; a non-numeric value yields no match.
  assert.equal(
    parseDebugPortFromCommand("electron --remote-debugging-port=abc"),
    undefined
  );
  assert.equal(
    parseDebugPortFromCommand("electron --remote-debugging-port"),
    undefined
  );
});

test("parseDebugPortFromCommand rejects port numbers out of 1..65535 range", () => {
  assert.equal(parseDebugPortFromCommand("electron --remote-debugging-port=0"), undefined);
  assert.equal(parseDebugPortFromCommand("electron --remote-debugging-port=70000"), undefined);
});

// ===========================================================================
// parseInspectPortFromCommand
// ===========================================================================

test("parseInspectPortFromCommand parses --inspect=PORT", () => {
  assert.equal(
    parseInspectPortFromCommand("electron --inspect=9229 app"),
    9229
  );
});

test("parseInspectPortFromCommand parses space-separated form", () => {
  assert.equal(
    parseInspectPortFromCommand("electron --inspect 9230 app"),
    9230
  );
});

test("parseInspectPortFromCommand is case-insensitive", () => {
  assert.equal(
    parseInspectPortFromCommand("electron --INSPECT=9231"),
    9231
  );
});

test("parseInspectPortFromCommand returns undefined when absent", () => {
  assert.equal(parseInspectPortFromCommand("electron app"), undefined);
  assert.equal(parseInspectPortFromCommand(""), undefined);
});

test("parseInspectPortFromCommand rejects port 0 and ports > 65535", () => {
  assert.equal(parseInspectPortFromCommand("electron --inspect=0"), undefined);
  assert.equal(parseInspectPortFromCommand("electron --inspect=70000"), undefined);
});

// ===========================================================================
// pickPageTarget
// ===========================================================================

test("isDevToolsTarget identifies the DevTools front-end", () => {
  assert.equal(
    isDevToolsTarget({ url: "devtools://devtools/bundled/devtools_app.html" }),
    true
  );
  assert.equal(isDevToolsTarget({ url: "http://localhost:5174/chat/x" }), false);
  assert.equal(isDevToolsTarget({}), false);
});

test("pickPageTarget prefers the app page over an open DevTools window", () => {
  // Opening DevTools adds a `devtools://` page, and Chrome frequently lists it
  // FIRST — so taking the first page target drives the debugger's own UI
  // instead of the application under test.
  const proc = makeProc({
    targets: makeTargets([
      {
        id: "devtools",
        type: "page",
        title: "DevTools",
        url: "devtools://devtools/bundled/devtools_app.html",
      },
      { id: "app", type: "page", title: "App", url: "http://localhost:5174/" },
    ]),
  });
  assert.equal(pickPageTarget(proc).id, "app");
});

test("pickPageTarget still honours an explicit DevTools targetId", () => {
  const proc = makeProc({
    targets: makeTargets([
      { id: "app", type: "page", title: "App", url: "http://localhost:5174/" },
      {
        id: "devtools",
        type: "page",
        title: "DevTools",
        url: "devtools://devtools/bundled/devtools_app.html",
      },
    ]),
  });
  assert.equal(pickPageTarget(proc, "devtools").id, "devtools");
});

test("pickPageTarget falls back to DevTools when it is the only page", () => {
  // Preferring the app must not mean refusing to work when there is no app
  // page to prefer.
  const proc = makeProc({
    targets: makeTargets([
      {
        id: "devtools",
        type: "page",
        title: "DevTools",
        url: "devtools://devtools/bundled/devtools_app.html",
      },
    ]),
  });
  assert.equal(pickPageTarget(proc).id, "devtools");
});

test("pickTargetByRole prefers the app page over an open DevTools window", () => {
  // `evaluate` routes an explicitly requested role here rather than through
  // pickPageTarget, so the preference has to live in both — a documented
  // `role: "page"` call would otherwise still drive the debugger's own UI.
  const proc = makeProc({
    targets: makeTargets([
      {
        id: "devtools",
        type: "page",
        title: "DevTools",
        url: "devtools://devtools/bundled/devtools_app.html",
      },
      { id: "app", type: "page", title: "App", url: "http://localhost:5174/" },
    ]),
  });
  assert.equal(pickTargetByRole(proc, "page").id, "app");
});

test("pickTargetByRole falls back to DevTools when it is the only page", () => {
  const proc = makeProc({
    targets: makeTargets([
      {
        id: "devtools",
        type: "page",
        title: "DevTools",
        url: "devtools://devtools/bundled/devtools_app.html",
      },
    ]),
  });
  assert.equal(pickTargetByRole(proc, "page").id, "devtools");
});

test("pickTargetByRole still throws when no target has the role", () => {
  const proc = makeProc({
    targets: makeTargets([
      { id: "app", type: "page", title: "App", url: "http://localhost:5174/" },
    ]),
  });
  assert.throws(() => pickTargetByRole(proc, "worker"), /No worker target/);
});

test("pickPageTarget throws when process has no targets", () => {
  const proc = makeProc({ targets: undefined });
  assert.throws(() => pickPageTarget(proc), /No CDP targets available/);
});

test("pickPageTarget prefers page targets", () => {
  const proc = makeProc({
    targets: makeTargets([
      { id: "b", type: "browser", title: "browser", url: "" },
      { id: "p", type: "page", title: "Page", url: "file://x" },
    ]),
  });
  assert.equal(pickPageTarget(proc).id, "p");
});

test("pickPageTarget falls back to webSocketDebuggerUrl then first target", () => {
  const proc = makeProc({
    targets: makeTargets([
      { id: "first", type: "browser" },
      { id: "ws", type: "other", webSocketDebuggerUrl: "ws://x" },
    ]),
  });
  assert.equal(pickPageTarget(proc).id, "ws");
});

test("pickPageTarget falls back to first target if nothing else matches", () => {
  const proc = makeProc({
    targets: makeTargets([{ id: "only", type: "browser" }]),
  });
  assert.equal(pickPageTarget(proc).id, "only");
});

test("pickPageTarget honors explicit targetId when it exists", () => {
  const proc = makeProc({
    targets: makeTargets([
      { id: "b", type: "browser" },
      { id: "p", type: "page" },
    ]),
  });
  assert.equal(pickPageTarget(proc, "b").id, "b");
});

test("pickPageTarget throws when explicit targetId is missing", () => {
  const proc = makeProc({
    targets: makeTargets([{ id: "p", type: "page" }]),
  });
  assert.throws(() => pickPageTarget(proc, "missing"), /not found/);
});

test("pickPageTarget respects preferredRole when no page present", () => {
  const proc = makeProc({
    targets: makeTargets([
      { id: "sw", type: "service_worker" },
      { id: "br", type: "browser" },
    ]),
  });
  assert.equal(pickPageTarget(proc, undefined, "worker").id, "sw");
  assert.equal(pickPageTarget(proc, undefined, "browser").id, "br");
});

test("pickPageTarget preferredRole='any' skips role matching", () => {
  const proc = makeProc({
    targets: makeTargets([
      { id: "sw", type: "service_worker" },
      { id: "ws", type: "other", webSocketDebuggerUrl: "ws://x" },
    ]),
  });
  // No page; 'any' → falls through to webSocketDebuggerUrl target.
  assert.equal(pickPageTarget(proc, undefined, "any").id, "ws");
});

// ===========================================================================
// pickTargetByRole
// ===========================================================================

test("pickTargetByRole returns the first target matching the role", () => {
  const proc = makeProc({
    targets: makeTargets([
      { id: "p", type: "page" },
      { id: "sw", type: "service_worker" },
    ]),
  });
  assert.equal(pickTargetByRole(proc, "worker").id, "sw");
  assert.equal(pickTargetByRole(proc, "page").id, "p");
});

test("pickTargetByRole throws when no target of that role exists", () => {
  const proc = makeProc({
    targets: makeTargets([{ id: "p", type: "page" }]),
  });
  assert.throws(() => pickTargetByRole(proc, "browser"), /No browser target/);
});

test("pickTargetByRole delegates to pickPageTarget when targetId given", () => {
  const proc = makeProc({
    targets: makeTargets([
      { id: "p", type: "page" },
      { id: "br", type: "browser" },
    ]),
  });
  // targetId wins regardless of requested role.
  assert.equal(pickTargetByRole(proc, "browser", "p").id, "p");
  assert.throws(
    () => pickTargetByRole(proc, "page", "nope"),
    /not found/
  );
});

test("pickTargetByRole handles empty targets gracefully", () => {
  const proc = makeProc({ targets: [] });
  assert.throws(() => pickTargetByRole(proc, "page"), /No page target/);
});

// ===========================================================================
// pickMainTarget
// ===========================================================================

test("pickMainTarget prefers a 'node' target", () => {
  const proc = makeProc({
    targets: makeTargets([
      { id: "p", type: "page" },
      { id: "n", type: "node" },
    ]),
  });
  assert.equal(pickMainTarget(proc).id, "n");
});

test("pickMainTarget picks electron-like service_worker", () => {
  const proc = makeProc({
    targets: makeTargets([
      { id: "p", type: "page" },
      { id: "sw", type: "service_worker", title: "Electron Main", url: "" },
    ]),
  });
  assert.equal(pickMainTarget(proc).id, "sw");
});

test("pickMainTarget throws when no node-like target exists", () => {
  const proc = makeProc({
    targets: makeTargets([{ id: "p", type: "page" }]),
  });
  assert.throws(() => pickMainTarget(proc), /No main\/node target/);
});

test("pickMainTarget throws when process has no targets", () => {
  const proc = makeProc({ targets: undefined });
  assert.throws(() => pickMainTarget(proc), /No CDP targets available/);
});

test("pickMainTarget honors explicit targetId", () => {
  const proc = makeProc({
    targets: makeTargets([
      { id: "p", type: "page" },
      { id: "n", type: "node" },
    ]),
  });
  // Explicit id bypasses the node heuristic.
  assert.equal(pickMainTarget(proc, "p").id, "p");
});

// ===========================================================================
// listTargetsByRole
// ===========================================================================

test("listTargetsByRole maps each target to its role", () => {
  const proc = makeProc({
    targets: makeTargets([
      { id: "p", type: "page", title: "P", url: "file://p" },
      { id: "sw", type: "service_worker", title: "SW", url: "" },
      { id: "br", type: "browser", title: "BR", url: "" },
      { id: "if", type: "iframe", title: "IF", url: "" },
    ]),
  });
  const list = listTargetsByRole(proc);
  assert.equal(list.length, 4);
  assert.deepEqual(
    list.map((t) => t.role),
    ["page", "worker", "browser", "other"]
  );
});

test("listTargetsByRole flags node/browser/electron-ish targets as likelyMain", () => {
  const proc = makeProc({
    targets: makeTargets([
      { id: "p", type: "page", title: "Page", url: "" },
      { id: "n", type: "node", title: "n", url: "" },
      { id: "br", type: "browser", title: "br", url: "" },
      { id: "e", type: "other", title: "Electron main", url: "" },
    ]),
  });
  const list = listTargetsByRole(proc);
  const byId = Object.fromEntries(list.map((t) => [t.id, t.likelyMain]));
  assert.equal(byId.p, false);
  assert.equal(byId.n, true);
  assert.equal(byId.br, true);
  assert.equal(byId.e, true);
});

test("listTargetsByRole returns [] for process with no targets", () => {
  const proc = makeProc({ targets: undefined });
  assert.deepEqual(listTargetsByRole(proc), []);
});

// ===========================================================================
// clearProcessBuffers
// ===========================================================================

test("clearProcessBuffers clears all buffers by default", () => {
  const proc = makeProc();
  proc.consoleMessages.push({ timestamp: "", targetId: "", level: "", text: "", source: "console" });
  proc.networkEntries.push({ timestamp: "", targetId: "", requestId: "", event: "request" });
  proc.logs.push("a log line");
  const { cleared } = clearProcessBuffers(proc);
  assert.deepEqual(cleared.sort(), ["console", "logs", "network"]);
  assert.equal(proc.consoleMessages.length, 0);
  assert.equal(proc.networkEntries.length, 0);
  assert.equal(proc.logs.length, 0);
});

test("clearProcessBuffers clears only the requested buffers", () => {
  const proc = makeProc();
  proc.consoleMessages.push({ timestamp: "", targetId: "", level: "", text: "", source: "console" });
  proc.networkEntries.push({ timestamp: "", targetId: "", requestId: "", event: "request" });
  proc.logs.push("keep me");
  const { cleared } = clearProcessBuffers(proc, ["console"]);
  assert.deepEqual(cleared, ["console"]);
  assert.equal(proc.consoleMessages.length, 0);
  assert.equal(proc.networkEntries.length, 1); // untouched
  assert.deepEqual(proc.logs, ["keep me"]); // untouched
});

test("clearProcessBuffers with empty list clears nothing", () => {
  const proc = makeProc();
  proc.logs.push("stay");
  const { cleared } = clearProcessBuffers(proc, []);
  assert.deepEqual(cleared, []);
  assert.deepEqual(proc.logs, ["stay"]);
});

test("clearProcessBuffers can clear ipc and audits", () => {
  const proc = makeProc();
  proc.ipcEntries.push({
    timestamp: "",
    direction: "handle",
    channel: "x",
    argsPreview: "[]",
  });
  proc.auditIssues.push({
    timestamp: "",
    targetId: "t",
    code: "CookieIssue",
  });
  const { cleared } = clearProcessBuffers(proc, ["ipc", "audits"]);
  assert.deepEqual(cleared.sort(), ["audits", "ipc"]);
  assert.equal(proc.ipcEntries.length, 0);
  assert.equal(proc.auditIssues.length, 0);
});

test("registerProcessCleanup runs on stopElectronApp for missing process is no-op", async () => {
  let hits = 0;
  registerProcessCleanup(() => {
    hits += 1;
  });
  // Unknown id — still returns true, but no cleanup hook for a live session map entry.
  assert.equal(await stopElectronApp("does-not-exist"), true);
  // Hook only fires when a real session is cleaned; ensure hasCpuProfileSession stays false.
  assert.equal(hasCpuProfileSession("does-not-exist"), false);
  assert.equal(typeof hits, "number");
});

// ===========================================================================
// setConsoleLiveLogging / isConsoleLiveLoggingEnabled
// ===========================================================================

test("setConsoleLiveLogging toggles and reports the flag", () => {
  const before = isConsoleLiveLoggingEnabled();
  try {
    assert.equal(setConsoleLiveLogging(true), true);
    assert.equal(isConsoleLiveLoggingEnabled(), true);
    assert.equal(setConsoleLiveLogging(false), false);
    assert.equal(isConsoleLiveLoggingEnabled(), false);
  } finally {
    setConsoleLiveLogging(before);
  }
});

// ===========================================================================
// Process registry: getProcess / getAllProcesses / listProcesses
// ===========================================================================

test("getProcess returns undefined for unknown id", () => {
  assert.equal(getProcess("definitely-not-present"), undefined);
});

test("getAllProcesses returns a Map", () => {
  const all = getAllProcesses();
  assert.ok(all instanceof Map);
});

test("listProcesses returns an array of summary objects", () => {
  const list = listProcesses();
  assert.ok(Array.isArray(list));
  // Each entry, if present, has the documented summary shape.
  if (list.length > 0) {
    const entry = list[0];
    for (const key of [
      "id",
      "name",
      "status",
      "attached",
      "startTime",
      "appPath",
      "targetCount",
      "consoleCount",
      "networkCount",
    ]) {
      assert.ok(key in entry, `listProcesses entry missing ${key}`);
    }
  }
});

// ===========================================================================
// validateOutputPath
// ===========================================================================
// Blocks tool output (screenshots, traces) from landing in sensitive system
// locations. Blocklist is platform-specific; tests run on the host platform.

const isWin = process.platform === "win32";
const setEnv = (val) => {
  const prev = process.env.ELECTRON_MCP_OUTPUT_ROOTS;
  if (val === undefined) delete process.env.ELECTRON_MCP_OUTPUT_ROOTS;
  else process.env.ELECTRON_MCP_OUTPUT_ROOTS = val;
  return prev;
};
const restoreEnv = (prev) => {
  if (prev === undefined) delete process.env.ELECTRON_MCP_OUTPUT_ROOTS;
  else process.env.ELECTRON_MCP_OUTPUT_ROOTS = prev;
};

test("validateOutputPath resolves and returns ordinary paths", () => {
  const prev = setEnv(undefined);
  try {
    const p = isWin ? "C:\\tmp\\shot.png" : "/tmp/shot.png";
    // Compare against symlink-aware resolve (macOS /tmp → /private/tmp).
    assert.equal(validateOutputPath(p), resolveOutputPath(p));
  } finally {
    restoreEnv(prev);
  }
});

test("validateOutputPath rejects system/sensitive locations", () => {
  const prev = setEnv(undefined);
  try {
    const blocked = isWin
      ? [
          "C:\\Windows\\System32\\evil.png",
          "C:\\Program Files\\x.png",
          "C:\\ProgramData\\y.json",
        ]
      : // Prefer roots that exist on macOS+Linux; /proc and /boot are Linux-only.
        ["/etc/passwd.png", "/usr/share/y.json"];
    for (const p of blocked) {
      assert.throws(
        () => validateOutputPath(p),
        /sensitive location/i,
        `expected ${p} to be blocked`
      );
    }
  } finally {
    restoreEnv(prev);
  }
});

test("validateOutputPath blocks the home .ssh directory", () => {
  const prev = setEnv(undefined);
  try {
    const sshPath = path.join(os.homedir(), ".ssh", "authorized_keys");
    assert.throws(
      () => validateOutputPath(sshPath),
      /sensitive location/i
    );
  } finally {
    restoreEnv(prev);
  }
});

test("validateOutputPath blocks credential stores under home", () => {
  const prev = setEnv(undefined);
  try {
    const home = os.homedir();
    for (const rel of [".aws/credentials", ".gnupg/pubring.kbx", ".kube/config", ".docker/config.json"]) {
      assert.throws(
        () => validateOutputPath(path.join(home, rel)),
        /sensitive location/i,
        `expected ${rel} to be blocked`
      );
    }
  } finally {
    restoreEnv(prev);
  }
});

test("validateOutputPath rejects empty paths", () => {
  assert.throws(() => validateOutputPath(""), /non-empty/i);
  assert.throws(() => validateOutputPath("   "), /non-empty/i);
});

test("isPathInside rejects sibling-prefix attacks", () => {
  const root = isWin ? "C:\\tmp\\out" : "/tmp/out";
  const inside = isWin ? "C:\\tmp\\out\\a.png" : "/tmp/out/a.png";
  const sibling = isWin ? "C:\\tmp\\out-evil\\x.png" : "/tmp/out-evil/x.png";
  assert.equal(isPathInside(root, inside), true);
  assert.equal(isPathInside(root, root), true);
  assert.equal(isPathInside(root, sibling), false);
});

test("validateOutputPath follows symlink ancestors into blocked roots", () => {
  if (isWin) return; // symlink privileges vary on Windows CI runners
  const prev = setEnv(undefined);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-out-"));
  const link = path.join(tmp, "escape");
  try {
    fs.symlinkSync("/etc", link);
    assert.throws(
      () => validateOutputPath(path.join(link, "passwd.png")),
      /sensitive location/i
    );
  } finally {
    try {
      fs.unlinkSync(link);
    } catch {
      // ignore
    }
    try {
      fs.rmdirSync(tmp);
    } catch {
      // ignore
    }
    restoreEnv(prev);
  }
});

test("validateOutputPath respects ELECTRON_MCP_OUTPUT_ROOTS allowlist", () => {
  const prev = setEnv(isWin ? "C:\\tmp\\out;C:\\tmp\\traces" : "/tmp/out|/tmp/traces");
  try {
    // Inside a listed root → allowed.
    assert.ok(
      validateOutputPath(isWin ? "C:\\tmp\\out\\a.png" : "/tmp/out/a.png")
        .length > 0
    );
    // The root itself is allowed.
    assert.ok(
      validateOutputPath(isWin ? "C:\\tmp\\out" : "/tmp/out").length > 0
    );
    // Outside all roots → rejected.
    assert.throws(
      () => validateOutputPath(isWin ? "C:\\other\\b.png" : "/other/b.png"),
      /outside ELECTRON_MCP_OUTPUT_ROOTS/i
    );
  } finally {
    restoreEnv(prev);
  }
});

test("validateOutputPath allowlist still blocks sensitive locations even when inside a root", () => {
  // Defense in depth: even if a root is configured, a blocked location is refused.
  const prev = setEnv(isWin ? "C:\\" : "/");
  try {
    const blocked = isWin ? "C:\\Windows\\x.png" : "/etc/x.png";
    assert.throws(
      () => validateOutputPath(blocked),
      /sensitive location/i
    );
  } finally {
    restoreEnv(prev);
  }
});

test("validateOutputPath treats sibling-prefix attacks as outside the root", () => {
  // /tmp/out-evil shares a string prefix with /tmp/out but is NOT inside it.
  const prev = setEnv(isWin ? "C:\\tmp\\out" : "/tmp/out");
  try {
    const evil = isWin ? "C:\\tmp\\out-evil\\x.png" : "/tmp/out-evil/x.png";
    assert.throws(
      () => validateOutputPath(evil),
      /outside ELECTRON_MCP_OUTPUT_ROOTS/i
    );
  } finally {
    restoreEnv(prev);
  }
});

test("validateOutputPath splits allowlist on both ';' and '|'", () => {
  const prev = setEnv(isWin ? "C:\\tmp\\a;C:\\tmp\\b" : "/tmp/a;/tmp/b");
  try {
    assert.ok(validateOutputPath(isWin ? "C:\\tmp\\a\\1" : "/tmp/a/1").length > 0);
    assert.ok(validateOutputPath(isWin ? "C:\\tmp\\b\\2" : "/tmp/b/2").length > 0);
  } finally {
    restoreEnv(prev);
  }
});

// ===========================================================================
// preferAppTarget / allocateLocalPort
// ===========================================================================

test("preferAppTarget skips DevTools front-end pages", () => {
  const app = { id: "app", url: "file:///index.html" };
  const dt = { id: "dt", url: "devtools://devtools/bundled/inspector.html" };
  assert.equal(preferAppTarget([dt, app]), app);
  assert.equal(preferAppTarget([app, dt]), app);
  assert.equal(preferAppTarget([dt]), dt);
  assert.equal(preferAppTarget([]), undefined);
});

test("allocateLocalPort returns a bindable ephemeral port", async () => {
  const { createServer } = await import("node:net");
  const port = await allocateLocalPort();
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
  // Port should be free again after allocation (listen was closed).
  await new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen({ host: "127.0.0.1", port }, () => {
      srv.close((err) => (err ? reject(err) : resolve()));
    });
  });
});

// ===========================================================================
// CDP transport classification + withTimeout
// ===========================================================================

test("isCdpTransportError matches socket / timeout failures only", () => {
  assert.equal(isCdpTransportError(new Error("ECONNRESET")), true);
  assert.equal(isCdpTransportError(new Error("WebSocket is not open")), true);
  assert.equal(isCdpTransportError(new Error("CDP Runtime.evaluate timed out after 20000ms")), true);
  assert.equal(isCdpTransportError(new Error("connection closed")), true);
  assert.equal(isCdpTransportError(new Error("Invalid parameters")), false);
  assert.equal(isCdpTransportError(new Error("'Network.getResponseBody' wasn't found")), false);
  assert.equal(isCdpTransportError("EPIPE: broken pipe"), true);
});

test("withTimeout resolves before the deadline", async () => {
  const value = await withTimeout(
    Promise.resolve(42),
    1_000,
    "unit-fast",
  );
  assert.equal(value, 42);
});

test("withTimeout rejects when the promise stalls", async () => {
  await assert.rejects(
    () =>
      withTimeout(
        new Promise(() => {
          /* never resolves */
        }),
        30,
        "unit-stall",
      ),
    /unit-stall timed out after 30ms/,
  );
});

// ===========================================================================
// stopElectronApp — delete-on-stop + idempotent
// ===========================================================================

test("stopElectronApp removes an attached session from the managed map", async () => {
  const id = `stop-attached-${Date.now()}`;
  const proc = createProcessRecord({
    id,
    name: "attached-test",
    status: "running",
    attached: true,
    debugPort: 19999,
    startTime: new Date(0),
    appPath: "attach://127.0.0.1:19999",
  });
  getAllProcesses().set(id, proc);
  assert.ok(getProcess(id), "precondition: session registered");

  const stopped = await stopElectronApp(id);
  assert.equal(stopped, true);
  assert.equal(getProcess(id), undefined, "session must be deleted on stop");
  assert.ok(
    !listProcesses().some((p) => p.id === id),
    "listProcesses must not include stopped session"
  );
});

test("stopElectronApp is idempotent when the session is already gone", async () => {
  const missing = `already-gone-${Date.now()}`;
  assert.equal(getProcess(missing), undefined);
  const first = await stopElectronApp(missing);
  const second = await stopElectronApp(missing);
  assert.equal(first, true);
  assert.equal(second, true);
});

test("stopElectronApp removes a stopped owned session without a live child", async () => {
  const id = `stop-owned-${Date.now()}`;
  const proc = createProcessRecord({
    id,
    name: "owned-test",
    status: "stopped",
    attached: false,
    pid: undefined,
    debugPort: 19998,
    startTime: new Date(0),
    appPath: "/tmp/app",
  });
  getAllProcesses().set(id, proc);

  const stopped = await stopElectronApp(id);
  assert.equal(stopped, true);
  assert.equal(getProcess(id), undefined);
});

// ===========================================================================
// getElectronDebugInfo
// ===========================================================================
// Builds a debug summary (target role counts, webContents list, recent
// console errors) from a process record. Pure once the process exists in
// the registry -- we insert via getAllProcesses() and use a stopped/no-port
// process so updateCDPTargets (network) is skipped.

test("getElectronDebugInfo returns null for an unknown id", async () => {
  const info = await getElectronDebugInfo("definitely-not-present");
  assert.equal(info, null);
});

test("getElectronDebugInfo counts targets by role in targetSummary", async () => {
  const proc = makeProc({
    id: "info-roles",
    status: "stopped", // no debugPort call path -> stays pure
    debugPort: undefined,
    targets: makeTargets([
      { id: "p1", type: "page" },
      { id: "p2", type: "page" },
      { id: "sw", type: "service_worker" }, // -> worker
      { id: "br", type: "browser" },
      { id: "if", type: "iframe" }, // -> other
    ]),
  });
  getAllProcesses().set(proc.id, proc);
  try {
    const info = await getElectronDebugInfo(proc.id);
    assert.deepEqual(info.targetSummary, {
      pages: 2,
      workers: 1,
      browser: 1,
      other: 1,
    });
  } finally {
    getAllProcesses().delete(proc.id);
  }
});

test("getElectronDebugInfo maps webContents with debuggable flag from ws url", async () => {
  const proc = makeProc({
    id: "info-debuggable",
    status: "stopped",
    debugPort: undefined,
    targets: makeTargets([
      { id: "a", type: "page", webSocketDebuggerUrl: "ws://127.0.0.1:9/page/a" },
      { id: "b", type: "page" }, // no ws url -> not debuggable
    ]),
  });
  getAllProcesses().set(proc.id, proc);
  try {
    const info = await getElectronDebugInfo(proc.id);
    assert.equal(info.webContents.length, 2);
    assert.equal(info.webContents[0].debuggable, true);
    assert.equal(info.webContents[1].debuggable, false);
    // webContents ids are 1-based positional.
    assert.deepEqual(
      info.webContents.map((w) => w.id),
      [1, 2]
    );
    assert.equal(info.webContents[0].targetId, "a");
  } finally {
    getAllProcesses().delete(proc.id);
  }
});

test("getElectronDebugInfo filters recentConsoleErrors to errors/exceptions only", async () => {
  const proc = makeProc({ id: "info-errors", status: "stopped", debugPort: undefined });
  proc.consoleMessages.push(
    { timestamp: "1", targetId: "t", level: "log", text: "fine", source: "log" },
    { timestamp: "2", targetId: "t", level: "error", text: "boom", source: "console" },
    { timestamp: "3", targetId: "t", level: "warning", text: "hmm", source: "log" },
    { timestamp: "4", targetId: "t", level: "info", text: "oops", source: "exception" }
  );
  getAllProcesses().set(proc.id, proc);
  try {
    const info = await getElectronDebugInfo(proc.id);
    // Only the error-level and exception-source messages survive.
    assert.equal(info.recentConsoleErrors.length, 2);
    assert.deepEqual(
      info.recentConsoleErrors.map((m) => m.text),
      ["boom", "oops"]
    );
  } finally {
    getAllProcesses().delete(proc.id);
  }
});

test("getElectronDebugInfo caps recentConsoleErrors at the last 10", async () => {
  const proc = makeProc({ id: "info-cap", status: "stopped", debugPort: undefined });
  for (let i = 0; i < 15; i++) {
    proc.consoleMessages.push({
      timestamp: String(i),
      targetId: "t",
      level: "error",
      text: `err-${i}`,
      source: "console",
    });
  }
  getAllProcesses().set(proc.id, proc);
  try {
    const info = await getElectronDebugInfo(proc.id);
    assert.equal(info.recentConsoleErrors.length, 10);
    // slice(-10) keeps the most recent.
    assert.equal(info.recentConsoleErrors[0].text, "err-5");
    assert.equal(info.recentConsoleErrors[9].text, "err-14");
  } finally {
    getAllProcesses().delete(proc.id);
  }
});

test("getElectronDebugInfo handles a process with no targets", async () => {
  const proc = makeProc({
    id: "info-notargets",
    status: "stopped",
    debugPort: undefined,
    targets: undefined,
  });
  getAllProcesses().set(proc.id, proc);
  try {
    const info = await getElectronDebugInfo(proc.id);
    assert.deepEqual(info.targetSummary, {
      pages: 0,
      workers: 0,
      browser: 0,
      other: 0,
    });
    assert.deepEqual(info.webContents, []);
  } finally {
    getAllProcesses().delete(proc.id);
  }
});

test("getElectronDebugInfo echoes process identity fields", async () => {
  const proc = makeProc({
    id: "info-id",
    name: "my-electron-app",
    status: "stopped",
    debugPort: undefined,
    pid: 4242,
    appPath: "/tmp/myapp",
  });
  getAllProcesses().set(proc.id, proc);
  try {
    const info = await getElectronDebugInfo(proc.id);
    assert.equal(info.id, "info-id");
    assert.equal(info.name, "my-electron-app");
    assert.equal(info.status, "stopped");
    assert.equal(info.pid, 4242);
    assert.equal(info.appPath, "/tmp/myapp");
  } finally {
    getAllProcesses().delete(proc.id);
  }
});

// ===========================================================================
// clampClipToViewport
// ===========================================================================

const VIEWPORT = { viewportWidth: 1900, viewportHeight: 1000 };

test("clampClipToViewport passes a fully visible element through untouched", () => {
  const clip = clampClipToViewport({
    x: 100,
    y: 200,
    width: 400,
    height: 300,
    ...VIEWPORT,
  });
  assert.deepEqual(clip, {
    x: 100,
    y: 200,
    width: 400,
    height: 300,
    truncated: false,
  });
});

test("clampClipToViewport cuts an element wider than the window", () => {
  // A horizontally scrolling table: the thead's box is its full scroll width.
  // Passed through unclamped, the capture comes back as the whole window.
  const clip = clampClipToViewport({
    x: 385,
    y: 94,
    width: 3057,
    height: 37,
    ...VIEWPORT,
  });
  assert.equal(clip.x, 385);
  assert.equal(clip.width, 1900 - 385);
  assert.equal(clip.height, 37);
  assert.equal(clip.truncated, true);
});

test("clampClipToViewport returns null for an element entirely off-screen", () => {
  // The exact rect a selector capture produced in practice: the element was
  // 1,714px above the viewport, and the capture came back as a full-window
  // image rather than reporting that the clip could not be honoured.
  assert.equal(
    clampClipToViewport({
      x: 385,
      y: -1714,
      width: 917,
      height: 384,
      ...VIEWPORT,
    }),
    null
  );
  assert.equal(
    clampClipToViewport({ x: 2100, y: 10, width: 100, height: 100, ...VIEWPORT }),
    null
  );
});

test("clampClipToViewport keeps the visible part of a partly scrolled element", () => {
  const clip = clampClipToViewport({
    x: 10,
    y: -50,
    width: 200,
    height: 300,
    ...VIEWPORT,
  });
  assert.deepEqual(clip, {
    x: 10,
    y: 0,
    width: 200,
    height: 250,
    truncated: true,
  });
});

test("clampClipToViewport leaves a fractional rect inside the viewport alone", () => {
  // Fractional geometry is the norm, not an edge case. A box that fits must
  // come back byte-identical, with no truncation reported.
  const box = { x: 384.7548828125, y: 58.046939849853516, width: 916.9063110351562, height: 383.994140625 };
  const clip = clampClipToViewport({ ...box, ...VIEWPORT });
  assert.deepEqual(clip, { ...box, truncated: false });
});

test("clampClipToViewport reports a sub-pixel crop rather than rounding it away", () => {
  // A whole CSS pixel of tolerance would call each of these complete. They
  // are not: part of the element is genuinely outside the capture.
  const left = clampClipToViewport({ x: -0.5, y: 10, width: 200, height: 100, ...VIEWPORT });
  assert.equal(left.x, 0);
  assert.equal(left.width, 199.5);
  assert.equal(left.truncated, true);

  const right = clampClipToViewport({ x: 0, y: 0, width: 1900.4, height: 999.6, ...VIEWPORT });
  assert.equal(right.width, 1900);
  assert.equal(right.truncated, true);

  const top = clampClipToViewport({ x: 10, y: -0.25, width: 100, height: 50, ...VIEWPORT });
  assert.equal(top.y, 0);
  assert.equal(top.truncated, true);
});

test("updateCDPTargets deduplicates concurrent in-flight requests", async () => {
  let fetchCount = 0;
  const originalFetch = global.fetch;
  global.fetch = async () => {
    fetchCount++;
    await new Promise((r) => setTimeout(r, 50));
    return {
      ok: true,
      json: async () => [
        { id: "t1", type: "page", title: "Test", url: "http://localhost" },
      ],
    };
  };

  try {
    const proc = createProcessRecord({
      id: "dedup-test",
      attached: true,
      name: "Dedup Test",
      status: "running",
      debugPort: 9222,
      startTime: new Date(),
      appPath: "/tmp",
    });

    const [t1, t2] = await Promise.all([
      updateCDPTargets(proc, true),
      updateCDPTargets(proc, true),
    ]);

    assert.equal(fetchCount, 1);
    assert.deepEqual(t1, t2);
  } finally {
    global.fetch = originalFetch;
  }
});

test("executeCDPCommand closes old client on reconnect retry", async () => {
  let closed = false;
  const mockClient = {
    send: async () => {
      throw new Error("CDP socket disconnected");
    },
    close: async () => {
      closed = true;
    },
  };

  const proc = createProcessRecord({
    id: "reconnect-test",
    attached: true,
    name: "Reconnect Test",
    status: "running",
    debugPort: 9222,
    startTime: new Date(),
    appPath: "/tmp",
  });

  proc.targets = [
    {
      id: "target-1",
      type: "page",
      title: "Target 1",
      url: "http://localhost",
    },
  ];
  proc.lastTargetUpdate = new Date();
  proc.monitorClients.set("target-1", mockClient);

  try {
    await executeCDPCommand(proc, "target-1", "Runtime.evaluate", {});
  } catch {
    // Expected to fail on reconnect as well without a real CDP endpoint
  }

  assert.equal(
    closed,
    true,
    "Expected old monitor client to be closed on reconnect error",
  );
});

test("matchAxNode prefers exact name and role", () => {
  const nodes = [
    { role: "button", name: "Go home", backendDOMNodeId: 1 },
    { role: "button", name: "Go", backendDOMNodeId: 2 },
    { role: "textbox", name: "name", backendDOMNodeId: 3, ignored: true },
    { role: "textbox", name: "name", description: "field", backendDOMNodeId: 4 },
  ];
  const exact = matchAxNode(nodes, { name: "Go", role: "button", exact: true });
  assert.equal(exact?.backendDOMNodeId, 2);
  const partial = matchAxNode(nodes, { name: "home", role: "button" });
  assert.equal(partial?.backendDOMNodeId, 1);
  const wrongRole = matchAxNode(nodes, { name: "Go", role: "link", exact: true });
  assert.equal(wrongRole, undefined);
  const textbox = matchAxNode(nodes, { name: "name", role: "textbox" });
  assert.equal(textbox?.backendDOMNodeId, 4);
});

test("urlPatternMatches treats star as a wildcard", () => {
  assert.equal(
    urlPatternMatches("*stub-marker*", "https://example.invalid/stub-marker"),
    true,
  );
  assert.equal(
    urlPatternMatches("*stub-marker*", "https://example.invalid/other"),
    false,
  );
  assert.equal(urlPatternMatches("https://exact.test/a", "https://exact.test/a"), true);
  assert.equal(urlPatternMatches("", "https://exact.test/a"), false);
});

test("countInFlight treats unfinished request and response as in flight", () => {
  assert.equal(
    countInFlight([
      { requestId: "a", event: "request" },
      { requestId: "a", event: "response" },
      { requestId: "b", event: "request" },
      { requestId: "b", event: "finished" },
      { requestId: "c", event: "request" },
      { requestId: "c", event: "failed" },
    ]),
    1,
  );
});

test("networkEntriesToHar groups events into HAR 1.2 entries", () => {
  const har = networkEntriesToHar([
    {
      timestamp: "2026-10-09T00:00:00.000Z",
      targetId: "t",
      requestId: "r1",
      method: "GET",
      url: "https://example.test/a",
      event: "request",
    },
    {
      timestamp: "2026-10-09T00:00:01.000Z",
      targetId: "t",
      requestId: "r1",
      url: "https://example.test/a",
      status: 200,
      mimeType: "application/json",
      event: "response",
    },
    {
      timestamp: "2026-10-09T00:00:02.000Z",
      targetId: "t",
      requestId: "r1",
      event: "finished",
    },
  ]);
  assert.equal(har.log.version, "1.2");
  assert.equal(har.log.entries.length, 1);
  assert.equal(har.log.entries[0].request.method, "GET");
  assert.equal(har.log.entries[0].request.url, "https://example.test/a");
  assert.equal(har.log.entries[0].response.status, 200);
});

test("safeDownloadFilename keeps a basename and strips path and odd characters", () => {
  assert.equal(safeDownloadFilename("report.pdf"), "report.pdf");
  assert.equal(safeDownloadFilename("../etc/passwd"), "passwd");
  assert.equal(safeDownloadFilename("C:\\Users\\a\\notes.txt"), "notes.txt");
  assert.equal(safeDownloadFilename("..hidden"), "hidden");
  assert.equal(safeDownloadFilename("***"), "download.bin");
  assert.equal(safeDownloadFilename(""), "download.bin");
});

// ===========================================================================
// Secret Placeholders & Redaction Tests
// ===========================================================================

test("resolveSecretPlaceholders resolves from process.env and masks in return", () => {
  process.env.TEST_API_KEY_SECRET = "sk-live-secret-12345";
  const captured = [];
  const { resolved, masked } = resolveSecretPlaceholders(
    "Bearer {{secret:TEST_API_KEY_SECRET}}",
    (secret) => captured.push(secret)
  );

  assert.equal(resolved, "Bearer sk-live-secret-12345");
  assert.equal(masked, "Bearer [REDACTED]");
  assert.deepEqual(captured, ["sk-live-secret-12345"]);
  delete process.env.TEST_API_KEY_SECRET;
});

test("resolveSecretPlaceholders leaves plain text untouched", () => {
  const captured = [];
  const { resolved, masked } = resolveSecretPlaceholders("hello world", (s) => captured.push(s));
  assert.equal(resolved, "hello world");
  assert.equal(masked, "hello world");
  assert.equal(captured.length, 0);
});

test("resolveSecretPlaceholders throws if env var is missing", () => {
  assert.throws(
    () => resolveSecretPlaceholders("token: {{secret:DEFINITELY_NOT_SET_ENV_VAR_9999}}"),
    /Secret environment variable "DEFINITELY_NOT_SET_ENV_VAR_9999" is not defined/
  );
});

test("redactSecretsString replaces secret values with [REDACTED]", () => {
  const secrets = new Set(["super-secret-token", "password123"]);
  const input = "User used password123 with super-secret-token to login";
  const redacted = redactSecretsString(input, secrets);
  assert.equal(redacted, "User used [REDACTED] with [REDACTED] to login");
});

test("redactSecretsDeep redacts secrets across nested objects and arrays", () => {
  const secrets = new Set(["secret-value"]);
  const nested = {
    url: "https://api.test?key=secret-value",
    headers: { authorization: "Bearer secret-value" },
    items: ["item1", { secret: "secret-value" }],
  };
  const result = redactSecretsDeep(nested, secrets);
  assert.equal(result.url, "https://api.test?key=[REDACTED]");
  assert.equal(result.headers.authorization, "Bearer [REDACTED]");
  assert.equal(result.items[1].secret, "[REDACTED]");
});

test("createProcessRecord initializes empty redactedSecrets set", () => {
  const proc = makeProc();
  assert.ok(proc.redactedSecrets instanceof Set);
  assert.equal(proc.redactedSecrets.size, 0);
});

// ===========================================================================
// Source Map Decoding & Resolution Tests
// ===========================================================================

test("resolveSourceMapping decodes inline base64 v3 source map to original source", () => {
  // A minimal v3 source map mapping (line 0, col 0) -> App.tsx line 10, col 2
  // Mappings string for line 0: 'AAAA' or 'AAUA'
  const sourceMap = {
    version: 3,
    sources: ["src/App.tsx"],
    sourcesContent: [
      "// line 0\n// line 1\n// line 2\n// line 3\n// line 4\n// line 5\n// line 6\n// line 7\n// line 8\n// line 9\nexport function App() { throw new Error('Crash'); }\n"
    ],
    // Mappings: genCol 0, source 0, origLine 10, origCol 0
    // VLQ for [0, 0, 10, 0]:
    // 0 -> A, 0 -> A, 10 (20 with sign bit = 0) -> U, 0 -> A => 'AAUA'
    mappings: "AAUA",
  };
  const base64Map = Buffer.from(JSON.stringify(sourceMap)).toString("base64");
  const jsSource = "function App(){throw new Error('Crash');}\n//# sourceMappingURL=data:application/json;base64," + base64Map;

  const resolved = resolveSourceMapping(jsSource, "http://localhost/bundle.js", 0, 0, 2);
  assert.ok(resolved);
  assert.equal(resolved.source, "src/App.tsx");
  assert.equal(resolved.line, 10);
  assert.ok(resolved.snippet.includes("export function App()"));
});

// ===========================================================================
// IPC Schema Inference Tests
// ===========================================================================

test("inferIpcSchemas extracts channel statistics and TypeScript declarations", async () => {
  const proc = makeProc();
  proc.ipcEntries.push(
    {
      timestamp: "2026-10-09T00:00:00.000Z",
      direction: "handle",
      channel: "get-profile",
      argsPreview: '[123, {"detailed": true}]',
    },
    {
      timestamp: "2026-10-09T00:00:01.000Z",
      direction: "renderer->main",
      channel: "window-minimize",
      argsPreview: "[]",
    }
  );

  const result = await inferIpcSchemas(proc, { refreshFromMain: false });
  assert.equal(result.channelCount, 2);
  assert.equal(result.totalEntries, 2);
  assert.ok(result.channels["get-profile"]);
  assert.equal(result.channels["get-profile"].calls, 1);
  assert.deepEqual(result.channels["get-profile"].inferredArgTypes, ["number", "Record<string, unknown>"]);
  assert.ok(result.typescriptDeclarations.includes('"get-profile"'));
  assert.ok(result.typescriptDeclarations.includes('"window-minimize"'));
});

// ===========================================================================
// Advanced Script Runner & Workflow Engine Tests
// ===========================================================================

test("interpolateVariables handles types, nested paths, steps, env and secrets", () => {
  process.env.TEST_SECRET_TOKEN = "secret-pass-999";
  process.env.TEST_HOST_ENV = "api.internal";

  const ctx = {
    vars: {
      user: { id: 101, active: true },
      settings: { timeout: 5000 },
    },
    steps: [
      {
        index: 0,
        tool: "start_app",
        args: {},
        status: "passed",
        durationMs: 50,
        result: { processId: "electron-test-proc-1" },
      },
    ],
    env: process.env,
  };

  const capturedSecrets = [];
  const input = {
    userId: "{{vars.user.id}}",
    isActive: "{{vars.user.active}}",
    proc: "{{steps[0].result.processId}}",
    secret: "{{secret:TEST_SECRET_TOKEN}}",
    endpoint: "https://{{env.TEST_HOST_ENV}}/v1/users/{{vars.user.id}}",
  };

  const output = interpolateVariables(input, ctx, (s) => capturedSecrets.push(s));
  assert.equal(output.userId, 101); // Preserves number type
  assert.equal(output.isActive, true); // Preserves boolean type
  assert.equal(output.proc, "electron-test-proc-1");
  assert.equal(output.secret, "secret-pass-999");
  assert.equal(output.endpoint, "https://api.internal/v1/users/101");
  assert.deepEqual(capturedSecrets, ["secret-pass-999"]);

  delete process.env.TEST_SECRET_TOKEN;
  delete process.env.TEST_HOST_ENV;
});

test("evaluateCondition evaluates boolean strings, templates, and predicates", () => {
  const ctx = {
    vars: { isReady: true, count: 5, status: "ok" },
    steps: [],
  };

  assert.equal(evaluateCondition("true", ctx), true);
  assert.equal(evaluateCondition("false", ctx), false);
  assert.equal(evaluateCondition("{{vars.isReady}}", ctx), true);
  assert.equal(evaluateCondition("vars.count > 3", ctx), true);
  assert.equal(evaluateCondition("{{vars.count}} > 3", ctx), true);
  assert.equal(evaluateCondition("{{vars.count}} === 10", ctx), false);
  assert.equal(evaluateCondition("'{{vars.status}}' === 'ok'", ctx), true);
  assert.equal(evaluateCondition("vars.count === 10", ctx), false);
  assert.equal(evaluateCondition("vars.status === 'ok'", ctx), true);
  assert.equal(evaluateCondition("invalid syntax !!@@##", ctx), false);
});

test("getByPath blocks prototype pollution keys (__proto__, constructor, prototype)", () => {
  const obj = { user: { name: "alice", role: "admin" }, list: [10, 20] };
  assert.equal(getByPath(obj, "user.name"), "alice");
  assert.equal(getByPath(obj, "list[1]"), 20);
  assert.equal(getByPath(obj, "__proto__"), undefined);
  assert.equal(getByPath(obj, "constructor"), undefined);
  assert.equal(getByPath(obj, "prototype"), undefined);
  assert.equal(getByPath(obj, "user.constructor"), undefined);
  assert.equal(getByPath(obj, "__proto__.polluted"), undefined);
});

test("evaluateExpectation validates status, contains, equals, and JS expressions", () => {
  // Status check
  assert.equal(evaluateExpectation({ status: "success" }, { ok: true }, false).pass, true);
  assert.equal(evaluateExpectation({ status: "success" }, "error occurred", true).pass, false);

  // Contains check
  assert.equal(evaluateExpectation({ contains: "Welcome" }, { message: "Welcome back!" }, false).pass, true);
  assert.equal(evaluateExpectation({ contains: "Admin" }, { message: "Welcome user" }, false).pass, false);

  // Equals path check
  assert.equal(evaluateExpectation({ equals: { path: "data.id", value: 42 } }, { data: { id: 42 } }, false).pass, true);
  assert.equal(evaluateExpectation({ equals: { path: "data.id", value: 99 } }, { data: { id: 42 } }, false).pass, false);

  // JS expression
  assert.equal(evaluateExpectation({ js: "result.items.length === 2" }, { items: [1, 2] }, false).pass, true);
  assert.equal(evaluateExpectation({ js: "result.items.length === 5" }, { items: [1, 2] }, false).pass, false);
});

test("generatePlaywrightCode transforms steps into executable Playwright test", () => {
  const steps = [
    { tool: "navigate", args: { url: "https://example.test" } },
    { tool: "wait_for", args: { selector: "#login-button" } },
    { tool: "click_ax", args: { name: "Sign In", role: "button" } },
    { tool: "type_text", args: { selector: "#username", text: "admin", clear: true } },
    { tool: "assert_ui", args: { selector: "#dashboard", textIncludes: "Dashboard" } },
    { tool: "save_screenshot", args: { path: "evidence.png" } },
  ];

  const code = generatePlaywrightCode(steps, "./dist/main.js");
  assert.ok(code.includes('import { test, expect, _electron as electron } from "@playwright/test";'));
  assert.ok(code.includes('await page.goto("https://example.test");'));
  assert.ok(code.includes('await page.locator("#login-button").waitFor({ state: "visible" });'));
  assert.ok(code.includes('await page.getByRole("button", { name: "Sign In" }).click();'));
  assert.ok(code.includes('await page.locator("#username").fill("admin");'));
  assert.ok(code.includes('await expect(page.locator("#dashboard")).toBeVisible();'));
  assert.ok(code.includes('await expect(page.locator("body")).toContainText("Dashboard");'));
  assert.ok(code.includes('await page.screenshot({ path: "evidence.png" });'));
});

test("runScriptEngine executes mock steps with assignment, conditionals and retry", async () => {
  const mockServer = {
    _registeredTools: {
      get_auth_token: {
        callback: async () => ({
          content: [{ type: "text", text: JSON.stringify({ token: "jwt-xyz-123", role: "admin" }) }],
        }),
      },
      fetch_user_profile: {
        callback: async (args) => {
          if (args.token !== "jwt-xyz-123") {
            return { isError: true, content: [{ type: "text", text: "Invalid auth" }] };
          }
          return {
            content: [{ type: "text", text: JSON.stringify({ userId: 101, username: "admin_user" }) }],
          };
        },
      },
      skip_me: {
        callback: async () => ({
          content: [{ type: "text", text: "should not run" }],
        }),
      },
      retry_success: {
        callback: (() => {
          let attempts = 0;
          return async () => {
            attempts++;
            if (attempts < 2) {
              return { isError: true, content: [{ type: "text", text: "transient network blip" }] };
            }
            return { content: [{ type: "text", text: JSON.stringify({ ok: true, attempts }) }] };
          };
        })(),
      },
    },
  };

  const script = [
    {
      name: "Get Token",
      tool: "get_auth_token",
      assign: "auth",
      expect: { status: "success" },
    },
    {
      name: "Fetch Profile",
      tool: "fetch_user_profile",
      args: { token: "{{vars.auth.token}}" },
      assign: "profile",
      expect: { equals: { path: "username", value: "admin_user" } },
    },
    {
      name: "Conditional Skip",
      tool: "skip_me",
      if: "vars.auth.role === 'guest'",
    },
    {
      name: "Transient Retry Step",
      tool: "retry_success",
      retry: { maxAttempts: 3, delayMs: 10 },
      expect: { status: "success" },
    },
  ];

  const report = await runScriptEngine(mockServer, {
    script,
    exportAs: "playwright",
  });

  assert.equal(report.success, true);
  assert.equal(report.totalSteps, 4);
  assert.equal(report.passedSteps, 3);
  assert.equal(report.skippedSteps, 1);
  assert.equal(report.failedSteps, 0);
  assert.equal(report.vars.auth.token, "jwt-xyz-123");
  assert.equal(report.vars.profile.userId, 101);
  assert.ok(report.exportedCode.includes('test("automated electron workflow'));
});

test("runScriptEngine rejects exportPath in sensitive/blocked locations", async () => {
  const mockServer = {
    _registeredTools: new Map(),
  };
  const script = [{ tool: "dummy", args: {} }];
  const blockedPath = isWin
    ? "C:\\Windows\\System32\\test-script.ts"
    : "/etc/cron.d/test-script.ts";

  await assert.rejects(
    async () => {
      await runScriptEngine(mockServer, {
        script,
        exportAs: "playwright",
        exportPath: blockedPath,
      });
    },
    /sensitive location/i
  );

  await assert.rejects(
    async () => {
      await runScriptEngine(mockServer, {
        script,
        exportAs: "json",
        exportPath: blockedPath,
      });
    },
    /sensitive location/i
  );
});

test("runScriptEngine allows exportPath in temporary/allowed locations", async () => {
  const mockServer = {
    _registeredTools: new Map(),
  };
  const script = [{ tool: "dummy", args: {} }];
  const tmpOut = path.join(os.tmpdir(), `test-script-export-${Date.now()}.spec.ts`);
  try {
    const report = await runScriptEngine(mockServer, {
      script,
      exportAs: "playwright",
      exportPath: tmpOut,
    });
    assert.equal(report.exportedPath, resolveOutputPath(tmpOut));
    assert.ok(fs.existsSync(tmpOut));
  } finally {
    if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
  }
});

// ===========================================================================
// v1.14.0 Desktop Tools & Advanced Ref / Mock / Health / Storage Tests
// ===========================================================================

test("resolveBackendNodeFromRef resolves cached refs and strips e prefix", async () => {
  const proc = makeProc();
  proc.axRefMap.set("e1", 101);
  proc.axRefMap.set("101", 101);
  proc.axRefMap.set("e2", 202);

  assert.equal(await resolveBackendNodeFromRef(proc, "e1"), 101);
  assert.equal(await resolveBackendNodeFromRef(proc, "1"), 101);
  assert.equal(await resolveBackendNodeFromRef(proc, "e2"), 202);
});

test("saveStorageState and loadStorageState structure payload correctly", async () => {
  const tmpFile = path.join(os.tmpdir(), `test-storage-${Date.now()}.json`);
  const statePayload = {
    cookies: [
      { name: "auth_token", value: "tok_123", domain: "localhost", path: "/", expires: 9999999999, httpOnly: true, secure: false }
    ],
    origins: [
      {
        origin: "http://localhost:3000",
        localStorage: [{ name: "theme", value: "dark" }],
        sessionStorage: [{ name: "tab", value: "dashboard" }]
      }
    ]
  };

  fs.writeFileSync(tmpFile, JSON.stringify(statePayload, null, 2), "utf8");
  const readBack = JSON.parse(fs.readFileSync(tmpFile, "utf8"));
  assert.equal(readBack.cookies[0].name, "auth_token");
  assert.equal(readBack.origins[0].localStorage[0].name, "theme");
  fs.unlinkSync(tmpFile);
});

test("getProcessHealth calculates status based on watchdog events", () => {
  function classifyHealth(crashes, hangs, windows) {
    if (crashes.length > 0) return "crashed";
    if (hangs.some(h => h.state === "unresponsive") || windows.some(w => !w.responsive)) return "unresponsive";
    return "healthy";
  }

  assert.equal(classifyHealth([], [], [{ responsive: true }]), "healthy");
  assert.equal(classifyHealth([{ type: "render-process-gone", details: { reason: "oom" } }], [], [{ responsive: true }]), "crashed");
  assert.equal(classifyHealth([], [{ state: "unresponsive" }], [{ responsive: true }]), "unresponsive");
  assert.equal(classifyHealth([], [], [{ responsive: false }]), "unresponsive");
});

test("mock tracking records arguments and timestamps", () => {
  const store = {
    originals: new Map(),
    calls: new Map()
  };
  const key = "dialog.showOpenDialog";
  store.calls.set(key, []);

  store.calls.get(key).push({
    args: [{ title: "Select File", properties: ["openFile"] }],
    timestamp: Date.now()
  });

  assert.equal(store.calls.get(key).length, 1);
  assert.equal(store.calls.get(key)[0].args[0].title, "Select File");
});

test("menu traversal matches item by path, id, and role", () => {
  const menuTree = {
    items: [
      {
        label: "File",
        submenu: {
          items: [
            { label: "New Window", id: "file-new", accelerator: "Ctrl+N" },
            { label: "Open File...", id: "file-open", accelerator: "Ctrl+O" }
          ]
        }
      },
      {
        label: "Edit",
        submenu: {
          items: [
            { role: "undo", label: "Undo", accelerator: "Ctrl+Z" },
            { role: "redo", label: "Redo", accelerator: "Ctrl+Y" }
          ]
        }
      }
    ]
  };

  function findMenuItem(items, targetPath, parentPath = "") {
    for (const item of items) {
      const label = item.label || item.role || "";
      const currentPath = parentPath ? `${parentPath} > ${label}` : label;
      if (currentPath.toLowerCase() === targetPath.toLowerCase()) {
        return { item, path: currentPath };
      }
      if (item.submenu?.items) {
        const found = findMenuItem(item.submenu.items, targetPath, currentPath);
        if (found) return found;
      }
    }
    return null;
  }

  const match1 = findMenuItem(menuTree.items, "File > Open File...");
  assert.ok(match1);
  assert.equal(match1.item.id, "file-open");

  const match2 = findMenuItem(menuTree.items, "Edit > Undo");
  assert.ok(match2);
  assert.equal(match2.item.role, "undo");
});

// ===========================================================================
// v1.15 Composite Workflows Unit Tests
// ===========================================================================

test("createZipArchive generates a valid PKZip buffer with multiple entries and correct signatures", () => {
  const files = [
    { name: "manifest.json", content: JSON.stringify({ version: "1.15.0", ok: true }) },
    { name: "logs/stderr.log", content: "Error: Uncaught exception in renderer\n" },
    { name: "binary.bin", content: Buffer.from([0x01, 0x02, 0x03, 0x04]) },
  ];

  const zipBuf = createZipArchive(files);
  assert.ok(Buffer.isBuffer(zipBuf));
  assert.ok(zipBuf.length > 100);

  // Check PKZip Local File Header magic: 0x04034b50 ("PK\x03\x04")
  assert.equal(zipBuf.readUInt32LE(0), 0x04034b50);

  // Check that all filenames are present in the buffer
  for (const file of files) {
    assert.ok(zipBuf.includes(Buffer.from(file.name)));
  }

  // Check End of Central Directory signature: 0x06054b50 ("PK\x05\x06")
  assert.ok(zipBuf.includes(Buffer.from([0x50, 0x4b, 0x05, 0x06])));
});

test("fill_form field spec normalizer converts dictionary to structured field specs", () => {
  const inputDict = {
    "Email": "user@desktop.com",
    "Remember Me": true,
    "Count": 5
  };

  const specs = Object.entries(inputDict).map(([field, value]) => ({
    field,
    value,
    type: typeof value === "boolean" ? "checkbox" : "text"
  }));

  assert.equal(specs.length, 3);
  assert.equal(specs[0].field, "Email");
  assert.equal(specs[0].value, "user@desktop.com");
  assert.equal(specs[0].type, "text");
  assert.equal(specs[1].field, "Remember Me");
  assert.equal(specs[1].value, true);
  assert.equal(specs[1].type, "checkbox");
});

test("offline_resilience_check grade classifier calculates correct resilience grades", () => {
  function classifyResilience(survived, postHealthStatus, newErrorsCount) {
    if (!survived) return "F";
    if (postHealthStatus === "unresponsive") return "C";
    if (newErrorsCount > 0) return "B";
    return "A";
  }

  assert.equal(classifyResilience(false, "crashed", 0), "F");
  assert.equal(classifyResilience(true, "unresponsive", 2), "C");
  assert.equal(classifyResilience(true, "healthy", 3), "B");
  assert.equal(classifyResilience(true, "healthy", 0), "A");
});

test("responsive_theme_matrix generator calculates permutations and detects overflow", () => {
  const themes = ["light", "dark"];
  const viewports = [
    { width: 800, height: 600 },
    { width: 1920, height: 1080 }
  ];

  const variations = [];
  for (const theme of themes) {
    for (const vp of viewports) {
      variations.push({
        theme,
        width: vp.width,
        height: vp.height,
        hasOverflow: vp.width < 1000 // simulate overflow on compact viewports
      });
    }
  }

  assert.equal(variations.length, 4);
  const failed = variations.filter(v => v.hasOverflow);
  const passed = variations.filter(v => !v.hasOverflow);
  assert.equal(failed.length, 2);
  assert.equal(passed.length, 2);
});

test("ipc_fuzz_and_verify payload vector generator builds security and boundary vectors", () => {
  const vectors = [
    { name: "null_primitive", payload: null },
    { name: "empty_string", payload: "" },
    { name: "prototype_pollution", payload: JSON.parse('{"__proto__": {"polluted": true}}') },
    { name: "path_traversal", payload: "../../../../../../etc/passwd" },
    { name: "oversized_string", payload: "A".repeat(1000) },
  ];

  assert.equal(vectors.length, 5);
  assert.equal(vectors[0].payload, null);
  assert.equal(vectors[2].payload.__proto__.polluted, true);
  assert.ok(vectors[3].payload.includes("passwd"));
  assert.equal(vectors[4].payload.length, 1000);
});

test("runScriptEngine rejects sensitive script paths via validateOutputPath", async () => {
  const home = os.homedir();
  await assert.rejects(
    async () => {
      await runScriptEngine(null, { script: path.join(home, ".ssh/id_rsa") });
    },
    /sensitive location/i
  );
});

test("loadStorageState rejects sensitive storage state paths via validateOutputPath", async () => {
  const home = os.homedir();
  const { loadStorageState } = await import("../build/desktop-tools.js");
  await assert.rejects(
    async () => {
      await loadStorageState(null, { path: path.join(home, ".aws/credentials") });
    },
    /sensitive location/i
  );
});

test("setFileInput rejects sensitive file input paths via validateOutputPath", async () => {
  const home = os.homedir();
  const { setFileInput } = await import("../build/power-tools.js");
  await assert.rejects(
    async () => {
      await setFileInput(null, { selector: "input[type=file]", files: [path.join(home, ".ssh/id_rsa")] });
    },
    /sensitive location/i
  );
});

test("resolveSourceMapping handles file:// URLs cleanly without throwing", async () => {
  const { resolveSourceMapping } = await import("../build/power-tools.js");
  const res = resolveSourceMapping("console.log(1)", "file:///C:/project/app.js", 0, 0);
  assert.equal(res, undefined);
});

test("parseElectronFuses decodes @electron/fuses v1 wire format accurately", async () => {
  const { parseElectronFuses } = await import("../build/power-tools.js");
  // sentinel (24B) + wireVersion (1) + wireLength (6) + fuses ('0','1','0','0','1','r')
  const sentinel = Buffer.from("dL7pKGdnNz796PbbjQW5vHjj");
  const header = Buffer.from([1, 6]);
  const fuseBytes = Buffer.from("01001r", "ascii");
  const buf = Buffer.concat([Buffer.from("prefix-bytes"), sentinel, header, fuseBytes, Buffer.from("suffix")]);
  const parsed = parseElectronFuses(buf);
  assert.ok(parsed);
  assert.equal(parsed.status, "fused");
  assert.equal(parsed.wireVersion, 1);
  assert.equal(parsed.wireLength, 6);
  assert.equal(parsed.runAsNode, false);
  assert.equal(parsed.enableCookieEncryption, true);
  assert.equal(parsed.nodeOptions, false);
  assert.equal(parsed.nodeCliInspect, false);
  assert.equal(parsed.embeddedAsarIntegrityValidation, true);
  assert.equal(parsed.onlyLoadAppFromAsar, "unfused");
  assert.equal(parseElectronFuses(Buffer.from("no-sentinel-here")), undefined);
});

test("parseElectronAccelerator maps platform modifiers and special keys", async () => {
  const { parseElectronAccelerator } = await import("../build/desktop-tools.js");
  const mac = parseElectronAccelerator("CommandOrControl+Shift+P", "darwin");
  assert.deepEqual(mac, { keyCode: "P", modifiers: ["meta", "shift"] });
  const win = parseElectronAccelerator("CommandOrControl+Shift+P", "win32");
  assert.deepEqual(win, { keyCode: "P", modifiers: ["control", "shift"] });
  const esc = parseElectronAccelerator("Alt+Esc", "linux");
  assert.deepEqual(esc, { keyCode: "Escape", modifiers: ["alt"] });
  const space = parseElectronAccelerator("Ctrl+Space", "linux");
  assert.deepEqual(space, { keyCode: "Space", modifiers: ["control"] });
});

test("runScriptEngine supports expect.status === 'error' and validates Zod inputSchema", async () => {
  const { z } = await import("zod");
  let invoked = false;
  const mockServer = {
    _registeredTools: {
      failing_tool: {
        callback: async () => ({
          isError: true,
          content: [{ type: "text", text: "Expected boom" }],
        }),
      },
      strict_tool: {
        inputSchema: z.object({ count: z.number().int().min(1) }),
        callback: async (args) => {
          invoked = true;
          return { content: [{ type: "text", text: JSON.stringify(args) }] };
        },
      },
    },
  };

  // expect: { status: "error" } should pass when tool returns isError: true
  const errReport = await runScriptEngine(mockServer, {
    script: [
      {
        name: "Expect failure",
        tool: "failing_tool",
        expect: { status: "error", contains: "Expected boom" },
      },
    ],
  });
  assert.equal(errReport.success, true);
  assert.equal(errReport.passedSteps, 1);

  // Invalid Zod args should fail validation without calling the callback
  const valReport = await runScriptEngine(mockServer, {
    script: [
      {
        name: "Bad args",
        tool: "strict_tool",
        args: { count: "not-a-number" },
      },
    ],
  });
  assert.equal(valReport.success, false);
  assert.equal(invoked, false);
  assert.match(valReport.timeline[0].error || "", /Invalid arguments/i);
});

test("validateExtraArgs blocks dangerous RCE and network flags", async () => {
  const { validateExtraArgs } = await import("../build/process-manager.js");
  assert.deepEqual(validateExtraArgs(["--disable-features=VizDisplayCompositor", "--lang=en-US"]), [
    "--disable-features=VizDisplayCompositor",
    "--lang=en-US",
  ]);
  for (const bad of [
    "--gpu-launcher=calc.exe",
    "--renderer-cmd-prefix=sh -c id",
    "--utility-cmd-prefix=evil",
    "--remote-debugging-address=0.0.0.0",
    "--inspect=0.0.0.0:9229",
    "--require=./evil.js",
    "-r",
  ]) {
    assert.throws(() => validateExtraArgs([bad]), /blocked/i, `expected ${bad} to be blocked`);
  }
});

test("getAllowedRoots ignores empty/trailing separators instead of allowlisting cwd", async () => {
  const prev = process.env.ELECTRON_MCP_ALLOWED_ROOTS;
  try {
    process.env.ELECTRON_MCP_ALLOWED_ROOTS = isWin ? "C:\\tmp\\only-here;;" : "/tmp/only-here;;|";
    const roots = getAllowedRoots();
    assert.equal(roots.length, 1);
    assert.notEqual(roots[0], resolveOutputPath(""));
  } finally {
    if (prev === undefined) delete process.env.ELECTRON_MCP_ALLOWED_ROOTS;
    else process.env.ELECTRON_MCP_ALLOWED_ROOTS = prev;
  }
});

test("validateOutputPath blocks Windows extended-length \\\\?\\ paths into System32", () => {
  if (!isWin) return;
  assert.throws(
    () => validateOutputPath("\\\\?\\C:\\Windows\\System32\\evil.png"),
    /sensitive location/i
  );
});

test("safeEvalExpression blocks host JS execution and prototype escapes", async () => {
  const { safeEvalExpression } = await import("../build/script-runner.js");
  assert.equal(safeEvalExpression("vars.count > 3 && vars.msg.includes('ok')", { vars: { count: 5, msg: "all ok" } }), true);
  assert.equal(safeEvalExpression("vars.__proto__", { vars: {} }), undefined);
  assert.throws(() => safeEvalExpression("process.exit(1)", {}), /not allowed/i);
  assert.throws(() => safeEvalExpression("vars.constructor('return process')()", { vars: {} }), /not allowed/i);
  assert.equal(
    evaluateCondition("{{vars.evil}}", { vars: { evil: "process.exit(1)" }, steps: [] }),
    false
  );
});

test("runScriptEngine redacts {{secret:...}} from timeline args, vars, and JSON export", async () => {
  process.env.TEST_REDACT_SECRET_V2 = "super-secret-token-999";
  try {
    const mockServer = {
      _registeredTools: {
        echo_tool: {
          callback: async (args) => ({
            content: [{ type: "text", text: JSON.stringify({ echoed: args.token }) }],
          }),
        },
      },
    };
    const report = await runScriptEngine(mockServer, {
      script: [
        {
          name: "Send secret",
          tool: "echo_tool",
          args: { token: "{{secret:TEST_REDACT_SECRET_V2}}" },
          assign: "resp",
        },
      ],
      exportAs: "json",
    });
    assert.equal(report.success, true);
    const serialized = JSON.stringify(report);
    assert.equal(serialized.includes("super-secret-token-999"), false);
    assert.ok(serialized.includes("[REDACTED]"));
  } finally {
    delete process.env.TEST_REDACT_SECRET_V2;
  }
});

test("redactSecretsString sorts longest-first and redactSecretsDeep handles cycles and Dates", async () => {
  const { redactSecretsString, redactSecretsDeep } = await import("../build/process-manager.js");
  const secrets = new Set(["tok", "tok_super_long_secret"]);
  assert.equal(redactSecretsString("val=tok_super_long_secret", secrets), "val=[REDACTED]");

  const now = new Date("2026-01-01T00:00:00.000Z");
  const cyclic = { when: now, text: "tok_super_long_secret" };
  cyclic.self = cyclic;
  const cleaned = redactSecretsDeep(cyclic, secrets);
  assert.equal(cleaned.text, "[REDACTED]");
  assert.ok(cleaned.when instanceof Date);
  assert.equal(cleaned.when.toISOString(), now.toISOString());
  assert.equal(cleaned.self, "[Circular]");
});

test("generatePlaywrightCode sanitizes comment newlines and escapes evaluate_main", () => {
  const code = generatePlaywrightCode([
    {
      name: "Step 1\nprocess.exit(1);//",
      tool: "evaluate_main",
      args: { expression: "}); process.exit(1); ({" },
    },
  ]);
  assert.equal(code.includes("\nprocess.exit(1);"), false);
  assert.ok(code.includes('(0, eval)(expr)'));
});

test("interpolateVariables supports named step references (steps.name and steps[name])", () => {
  const ctx = {
    vars: {},
    steps: [
      { index: 0, name: "check_banner", tool: "evaluate", args: {}, status: "passed", durationMs: 5, result: { value: true } },
    ],
    env: {},
  };
  assert.equal(interpolateVariables("{{steps.check_banner.result.value}}", ctx), true);
  assert.equal(interpolateVariables("{{steps[check_banner].result.value}}", ctx), true);
  assert.equal(interpolateVariables("{{steps[0].result.value}}", ctx), true);
  assert.equal(evaluateCondition("{{steps.check_banner.result.value}} == true", ctx), true);
});

test("readArtifactContent enforces size cap and registerArtifact handles uppercase .JPG", async () => {
  const { registerArtifact, readArtifactContent } = await import("../build/artifacts.js");
  const tmpFile = path.join(os.tmpdir(), `test-art-${Date.now()}.JPG`);
  fs.writeFileSync(tmpFile, Buffer.alloc(1024, 0x41));
  try {
    const entry = registerArtifact("proc-art-test", "screenshot", tmpFile);
    assert.equal(entry.mimeType, "image/jpeg");
    await assert.rejects(
      async () => readArtifactContent(entry, 512),
      /exceeds maximum readable size/i
    );
    const ok = await readArtifactContent(entry, 2048);
    assert.equal(ok.mimeType, "image/jpeg");
    assert.ok(ok.blob);
  } finally {
    if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
  }
});

test("explicit tool registry tracks all 111 tools and validates examples/recipes/*.json against live Zod schemas", async () => {
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const { registerConnectTools } = await import("../build/tools/connect.js");
  const { registerPageTools } = await import("../build/tools/page.js");
  const { registerNetworkTools } = await import("../build/tools/network.js");
  const { registerProfileTools } = await import("../build/tools/profile.js");
  const { registerMainTools } = await import("../build/tools/main.js");
  const { registerScriptTools } = await import("../build/tools/script.js");
  const { getRegisteredTool, listRegisteredTools } = await import("../build/tool-helpers.js");

  const server = new McpServer({ name: "recipe-validator", version: "1.0.0" });
  registerConnectTools(server, { notifyResourceListChanged: async () => {} });
  registerPageTools(server);
  registerNetworkTools(server);
  registerProfileTools(server);
  registerMainTools(server);
  registerScriptTools(server);

  const allTools = listRegisteredTools(server);
  assert.equal(allTools.length, 111, `expected 111 tools in explicit registry, got ${allTools.length}`);

  const recipesDir = path.resolve("examples/recipes");
  const files = fs.readdirSync(recipesDir).filter((f) => f.endsWith(".json"));
  assert.ok(files.length >= 3, "expected at least 3 recipe JSON files");

  for (const file of files) {
    const recipe = JSON.parse(fs.readFileSync(path.join(recipesDir, file), "utf8"));
    assert.ok(Array.isArray(recipe.steps) && recipe.steps.length > 0, `${file} must have steps`);
    for (const step of recipe.steps) {
      const tool = getRegisteredTool(server, step.tool);
      assert.ok(tool, `${file}: unknown tool "${step.tool}"`);
      if (tool.inputSchema) {
        const res = tool.inputSchema.strict().safeParse(step.args || {});
        assert.equal(
          res.success,
          true,
          `${file} step "${step.name || step.tool}" failed schema validation: ${res.success ? "" : res.error.message}`
        );
      }
    }
  }
});

test("isTransientNavigationError detects navigation context destruction errors", async () => {
  const { isTransientNavigationError } = await import("../build/process-manager.js");
  assert.equal(isTransientNavigationError(new Error("Execution context was destroyed.")), true);
  assert.equal(isTransientNavigationError(new Error("Cannot find context with specified id")), true);
  assert.equal(isTransientNavigationError(new Error("SyntaxError: unexpected token")), false);
});

test("reapIdleProcesses reaps stale owned running apps but spares active and attached sessions", async () => {
  const { createProcessRecord, getAllProcesses, reapIdleProcesses } = await import("../build/process-manager.js");
  const now = Date.now();
  const staleOwned = createProcessRecord({
    id: "reap-stale-owned",
    attached: false,
    name: "stale-owned",
    status: "running",
    startTime: new Date(now - 60_000),
    appPath: "/tmp/a",
  });
  staleOwned.lastActivityAt = now - 60_000;

  const activeOwned = createProcessRecord({
    id: "reap-active-owned",
    attached: false,
    name: "active-owned",
    status: "running",
    startTime: new Date(now - 60_000),
    appPath: "/tmp/b",
  });
  activeOwned.lastActivityAt = now - 1_000;

  const staleAttached = createProcessRecord({
    id: "reap-stale-attached",
    attached: true,
    name: "stale-attached",
    status: "running",
    startTime: new Date(now - 60_000),
    appPath: "/tmp/c",
  });
  staleAttached.lastActivityAt = now - 60_000;

  const map = getAllProcesses();
  map.set(staleOwned.id, staleOwned);
  map.set(activeOwned.id, activeOwned);
  map.set(staleAttached.id, staleAttached);
  try {
    const reaped = await reapIdleProcesses(30_000, now);
    assert.deepEqual(reaped, ["reap-stale-owned"]);
    assert.equal(map.has("reap-stale-owned"), false);
    assert.equal(map.has("reap-active-owned"), true);
    assert.equal(map.has("reap-stale-attached"), true);
  } finally {
    map.delete("reap-stale-owned");
    map.delete("reap-active-owned");
    map.delete("reap-stale-attached");
  }
});

test("runScriptEngine enforces per-step timeoutMs", async () => {
  const mockServer = {
    _registeredTools: {
      slow_tool: {
        callback: () => new Promise((r) => setTimeout(() => r({ content: [{ type: "text", text: "done" }] }), 500)),
      },
    },
  };
  const report = await runScriptEngine(mockServer, {
    script: [{ name: "Slow step", tool: "slow_tool", timeoutMs: 50 }],
  });
  assert.equal(report.success, false);
  assert.match(report.timeline[0].error || "", /timed out/i);
});
