# Changelog

## 1.15.3

### Deep Audit: Critical Bug Fixes, Security Hardening, Architecture & Enhancements
- **Critical Bug Fixes**:
  - Fixed `wait_for({ hidden })` `ReferenceError` on unquoted `none`/`hidden` and string `opacity` comparison (`src/process-manager.ts`).
  - Fixed `ipc_fuzz_and_verify` targeting the renderer page instead of the main process (`pickMainTarget`), wired `iterations`/`timeoutMs`, and added `process.getBuiltinModule('module')` + `_linkedBinding('electron_browser_ipc')` fallbacks in `LOAD_ELECTRON`.
  - Fixed `perf_snapshot` passing `targetId` as `filePath` to `stopCoverage`, prevented `Profiler.disable` races between concurrent CPU profile and coverage stops, added `DOM.enable` before `CSS.enable`, and wrapped snapshot lifecycle in `try/finally`.
  - Fixed `fill_form` ref clicks (using real `Input.dispatchMouseEvent` instead of clicking `body`), implemented `type: "file"` via `setFileInput`, fixed `<select>` refs, checkbox desired-state checks, text ref clearing, and accurate `submitted` reporting.
  - Aligned `injectSetOfMarks` (`vision({ markElements: true })`) 1:1 with `axRefMap` refs via `DOM.getBoxModel` and cleared stale refs between snapshots.
  - Fixed `@electron/fuses` v1 binary parsing (correct `idx + 26` offset and `'0'`/`'1'` byte values) and switched to async 1 MB chunked binary scanning.
  - Implemented real Electron accelerator parsing and `webContents.sendInputEvent` key dispatch in `trigger_shortcut`.
  - Fixed `resolve_stack` to preserve active breakpoints in `Debugger.disable`, wired `resolveSourceMapping`, and enforced `validateOutputPath` on local `file://` reads.
  - Fixed `run_script` `expect: { status: "error" }`, added Zod `inputSchema` validation, named step refs (`{{steps.name.result}}`), and per-step `timeoutMs`.
  - Fixed network/console failure filters (`e.event === "failed"`, `m.level === "error" | "assert" | m.source === "exception"`).
  - Fixed Windows/POSIX process-tree teardown in `stopElectronApp` (preventing false `process_crashed` events and child orphans) and added graceful shutdown handlers (`SIGINT`/`SIGTERM`/`transport.onclose`).
- **Security & Sandboxing Hardening**:
  - Replaced `new Function` in `run_script` (`evaluateCondition` / `evaluateExpectation`) with a zero-dependency recursive-descent `safeEvalExpression` parser blocking host JS execution and prototype escapes.
  - Closed plaintext secret leaks across `run_script` timeline/vars/JSON export, MCP resources (`electron://process`, `electron://logs`, `electron://console`), `get_console_messages`, `triage`, `get_response_body`, `repro_bundle`, and live MCP logs; sorted redaction longest-first and made `redactSecretsDeep` cycle-safe and `Date`-preserving.
  - Hardened path sandboxing against dangling symlinks (`lstatSync` + `readlinkSync`), trailing `;`/`|` allowlist separators, Windows `\\?\` extended paths, and macOS case-insensitivity/system roots.
  - Scoped `--no-sandbox` auto-flag strictly to headless Linux and blocked dangerous Chromium/Node RCE & network flags in `start_app` `extraArgs`.
  - Hardened `mock_electron_api` (`JSON.stringify`-escaped lazy compilation, 500-entry call cap) and `generatePlaywrightCode` (comment newline sanitization, escaped `evaluate_main`, regex escaping).
- **Reliability, Architecture & Enhancements**:
  - Extracted `src/security/paths.ts` and `src/security/secrets.ts`, added an explicit per-server typed tool registry (`src/tool-helpers.ts`), unified Electron binary resolution (`src/server-info.ts`), and streamed `takeHeapSnapshot` directly to disk.
  - Added navigation-resilient auto-retry on transient `Execution context was destroyed` errors in `wait_for` and `navigatePage`.
  - Added optional idle-timeout process reaper (`ELECTRON_MCP_IDLE_TIMEOUT_MS`).
  - Enforced 10 MB `readArtifactContent` safety cap, fixed `waitNetworkIdle` ring-buffer wrap, `setVirtualClock` open-ended advance, `get_downloads` artifact registration, `repro_bundle` temp-file cleanup, and input double-scroll/double-drop/digit-code bugs.
  - Exposed `markElements` on `vision`, `ref` on `scroll`, `captureScreenshots` on `responsive_theme_matrix`, made `get_logs` `processId` optional, and added a live strict Zod validator test for `examples/recipes/*.json`.
- Quality: **163 passing unit tests**, 100% smoke test pass rate across all 111 tools, 9 resources, and 6 prompts.

## 1.15.2

### Security Hardening & Robustness
- **Security (`setFileInput` Sandboxing)**: Enforce strict `validateOutputPath` checks on every path provided to `set_file_input` (`src/power-tools.ts`). Prevents unintended staging or exfiltration of sensitive local files (`~/.ssh`, `.aws`, `.env`, system binaries) via file input dialogs.
- **Security (`loadStorageState` Sandboxing)**: Validate file paths via `validateOutputPath` when restoring cookies and storage states in `load_storage_state` (`src/desktop-tools.ts`), preventing arbitrary file reads across blocked roots or outside `ELECTRON_MCP_OUTPUT_ROOTS`.
- **Security (`run_script` Recipe Path Sandboxing)**: Enforce `validateOutputPath` before loading JSON script recipe files from disk in `run_script` (`src/script-runner.ts`).
- **Security (`getByPath` Prototype Pollution Defense)**: Defend against prototype pollution attacks across workflow variables and step results in `getByPath` (`src/script-runner.ts`) by rejecting property paths referencing `__proto__`, `constructor`, or `prototype`.
- **Compound Condition Evaluation**: Fixed compound template expressions in `evaluateCondition` (`src/script-runner.ts`). Conditions containing template variables (e.g. `{{vars.count}} > 2` or `{{steps[0].result.val}} == true`) now correctly interpolate variables into valid JavaScript expressions prior to evaluation instead of failing silently to `false`.
- **Cross-Platform `file://` Resolution**: Replaced brittle URL prefix stripping with Node's native `fileURLToPath` in `resolveStack` and `resolveSourceMapping` (`src/power-tools.ts`), resolving Windows leading-slash discrepancies (`/C:/...`) and ensuring local stack traces and source maps resolve cleanly across all operating systems.
- Quality: **147 passing unit tests**, 100% smoke test pass rate across all 111 tools, 9 resources, and 6 prompts.

## 1.15.1

### Bug Fixes & Security Hardening
- **Security (Arbitrary File Write / CWE-22, #43)**: Enforce strict `validateOutputPath` checks on `exportPath` in `run_script` (`src/script-runner.ts`), `save_storage_state` (`src/desktop-tools.ts`), and `repro_bundle` / `responsive_theme_matrix` (`src/composite-tools.ts`). Blocks path traversal and attempts to write to sensitive or system directories (`OUTPUT_BLOCKED_ROOTS`) and adheres to `ELECTRON_MCP_OUTPUT_ROOTS`.
- **Packaging & Client Installation (Exit Code 1 / Handshake Failure, #42)**: Removed broken `postinstall` script from `package.json`. The unpublished `scripts/ensure-electron.mjs` was causing `npx -y electron-debug-mcp` to fail with `MODULE_NOT_FOUND` during MCP initialize in GitHub Copilot, Cursor, and Claude Desktop. Local development and CI continue to automatically ensure the Electron binary via `pretest`.

## 1.15.0

### Composite Superpowers & Resilience Workflows
- **`repro_bundle` (One-Shot Bug Repro Bundle & GitHub Issue Generator)**:
  - Generates a self-contained `.zip` repro archive combining full viewport screenshot, complete MHTML DOM snapshot, HAR network replay, recent console errors and exceptions, stderr logs, process health metrics, and OS/Electron diagnostic info.
  - Automatically writes a GitHub-ready Markdown issue report and registers the bundle as a persistent artifact (`electron://artifact/{id}`).
  - Built with a pure Node.js zero-dependency PKZip generator (`zlib.deflateRawSync` + `zlib.crc32`) — zero external runtime dependencies.
- **`fill_form` (Smart Multi-Field Accessible & Secret Form Solver)**:
  - Fills complex forms in a single turn from either a key-value dictionary or structured array of field specs.
  - Automatically resolves targets via accessibility tree labels, ARIA attributes, placeholders, names, element IDs, CSS selectors, or `ref` markers (`e1`).
  - Seamlessly handles text inputs, `<select>` dropdowns, checkboxes, radio buttons, and file attachments.
  - Built-in `{{secret:ENV_VAR}}` injection with automatic secret masking and redaction.
  - Optional submit button triggering, network idle synchronization, and post-submission UI assertions.
- **`offline_resilience_check` (Network Chaos & Fault Recovery Scorecard)**:
  - Simulates real-world network disruptions (offline disconnection, high latency, or HTTP 500 server errors) during user interactions.
  - Measures unhandled rejections, console error spikes, and process stability under network stress.
  - Restores network conditions, verifies UI/process recovery, and issues an executive Resilience Grade (`A` through `F`).
- **`responsive_theme_matrix` (Theme & Viewport Compatibility Sweep)**:
  - Automated compatibility sweep across multiple color schemes (`light`, `dark`) and viewport dimensions.
  - Evaluates DOM bounding-box overflow (`document.documentElement.scrollWidth > window.innerWidth`) to catch horizontal scrollbars and clipped layout elements.
  - Optionally captures high-resolution visual screenshot artifacts for every permutation.
- **`ipc_fuzz_and_verify` (IPC Security & Crash Hardening Fuzzer)**:
  - Probes renderer-to-main IPC channels with security boundary payloads: `null` primitives, empty strings, prototype pollution vectors (`__proto__`), path traversal strings (`../../../../etc/passwd`), oversized buffers, and deeply nested objects.
  - Continuously monitors main process health and responsiveness to ensure handlers do not trigger unhandled crashes or process termination.
  - Emits vulnerability severity scores, hardening status (`hardened`, `vulnerable`, `crashed`), and concrete security recommendations.
- Surface: **111 tools · 9 resources · 6 prompts** (140 passing unit tests and full end-to-end smoke test suite).

## 1.14.0

### Features & Desktop Automation Surface
- **Ref-Based Locators & Set-of-Marks Visual Prompting**:
  - `snapshot` now tags interactive accessibility elements with stable reference identifiers (`ref: "e1"`, `ref: "e2"`, mapped to underlying `backendDOMNodeId`).
  - Action tools (`click`, `hover`, `type_text`, `scroll`, `drag`) now accept `ref` directly as an alternative to CSS selectors, completely eliminating brittle selector queries.
  - `vision` and `snapshot` support `markElements: true`, dynamically overlaying high-contrast Set-of-Marks badges on all interactive elements in the viewport with zero external dependencies, taking the screenshot, and cleanly restoring the DOM.
- **Electron Native API Mocking & Spying**:
  - `mock_electron_api`: Mock native Electron APIs (`dialog.showOpenDialog`, `shell.openExternal`, `app.getPath`, `clipboard`, `autoUpdater`) in the main process with custom return values or async implementations.
  - `get_mock_calls`: Retrieve tracked call counts, argument arrays, and timestamps.
  - `restore_electron_mocks`: Restore original native implementations and purge call history.
- **Application Menu & Accelerator Driver**:
  - `get_application_menu`: Inspect the native `Menu.getApplicationMenu()` tree with roles, labels, enabled/checked states, and accelerator shortcuts.
  - `click_menu_item`: Programmatically click menu items by path (`"File > Save"`), role, or id.
  - `trigger_shortcut`: Check registration and trigger Electron global accelerators.
- **Process Health & Crash Watchdog**:
  - `get_process_health`: Live health status (`healthy`, `unresponsive`, `crashed`), tracking `render-process-gone` (OOM, killed, exit codes), window hangs/unresponsive events, memory consumption (RSS, heap), and stderr tail.
- **Storage State Snapshot & Restore**:
  - `save_storage_state`: Export cookies, `localStorage`, and `sessionStorage` into standardized Playwright-compatible storage state JSON artifacts (`electron://artifact/{id}`).
  - `load_storage_state`: Restore cookies and origin storage directly into running Electron sessions for instant auth bypass and state replay.
- Surface: **106 tools · 9 resources · 6 prompts** (135 passing unit tests and full smoke suite).

## 1.13.0

### Features & Workflow Automation
- **`run_script` (Server-Side Workflow Engine & Codegen)** — execute structured multi-step automation scripts in a single roundtrip with zero client latency:
  - **Variable Interpolation & Context**: Pass dynamic variables (`{{vars.key}}`), reference previous step results (`{{steps[stepId].result.path}}`), access environment variables (`{{env.KEY}}`), and inject masked secrets (`{{secret:KEY}}`) with exact type preservation for primitives, booleans, numbers, and nested objects.
  - **Conditional Branching**: Execute steps conditionally via `if` expressions supporting truthiness, equality (`==`, `!=`), comparisons (`>`, `<`, `>=`, `<=`), and logical operators (`&&`, `||`).
  - **Expectation Assertions**: Validate steps with `expect: { status, contains, equals, js }`. Custom JS expressions evaluate directly against `result` to verify app invariants.
  - **Execution Resilience**: Per-step retry configuration (`retries`, `delayMs`) with exponential backoff for flaky UI transitions or async state convergence.
  - **Automatic Failure Diagnostics**: On step assertion failure or unhandled tool error, automatically captures a viewport screenshot artifact (`electron://artifact/{id}`) and extracts recent console errors and failed network requests.
  - **Playwright Test Codegen**: Set `exportAs: "playwright"` to compile executed workflows into standalone, ready-to-run Playwright `_electron` test specifications (`.spec.ts`) with selector locators, input actions, and assertions.
- Surface: **97 tools · 9 resources · 6 prompts**.

## 1.12.0

### Features & Composite Workflows
- **`electron_security_audit`** — comprehensive security checklist audit for Electron apps. Inspects all `webContents` for `nodeIntegration`, `contextIsolation`, `sandbox`, `webSecurity`, `allowRunningInsecureContent`, `setWindowOpenHandler`, `will-navigate` listeners, and validates Electron binary fuses (`runAsNode`, `nodeCliInspect`). Returns structured findings, score (0-100), and letter grade.
- **Secret Placeholders & Redaction** — `type_text` and `type_ax` now support `{{secret:ENV_VAR}}` syntax, resolving values from `process.env`. Automatically masks inputs and redacts secret values across stdout/stderr logs, console messages, network entries, IPC tap logs, and HAR exports with `[REDACTED]`.
- **`network_failure_report`** — composite network diagnosis tool that filters failures (status >= 400 or failed network calls), fetches response bodies inline, and automatically exports and registers a HAR artifact.
- **`perf_snapshot`** — composite workflow coordinating CDP tracing, CPU profiling, and JS/CSS coverage over an interaction or reload, stopping all collectors and returning an aggregated performance bundle with artifact URIs.
- **`ipc_invoke` & `ipc_schema_inference`** — directly invoke main-process IPC handle handlers with arguments, and automatically infer contracts, argument shapes, and TypeScript declarations from captured IPC traffic.
- **`leak_check`** — memory leak detector measuring DOM node, event listener, document, and heap growth across repeated iterations post-garbage collection.
- **Source Map Awareness (`bundle_source_maps`)** — `resolve_stack` now decodes v3 source maps (both inline base64 and adjacent `.map` files) back to original source files, lines, and source code snippets.
- **`act_and_verify` & `triage`** — one-shot composite tools: `act_and_verify` runs an action, waits for network idle, verifies assertions, and automatically captures a failure screenshot; `triage` provides an executive crash and failure diagnostic combining page state, console errors, network failures, audit issues, and resolved exception stack traces.
- Surface: **96 tools · 9 resources · 6 prompts**.

## 1.11.0

### Features & Ergonomics
- **Tool Annotations** — all 88 tools now provide standard MCP `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`). MCP clients (Cursor, Claude, Antigravity) can auto-approve read-only inspection tools without manual confirmation prompts.
- **Optional `processId`** — when only one Electron app is running under the server, `processId` is now optional across all tools, auto-resolving to the active process.
- **Artifacts Resource System** — new `electron://artifacts` and `electron://artifact/{id}` resources. Tools that write outputs (`save_screenshot`, `export_har`, `stop_tracing`, `stop_cpu_profile`, `heap_snapshot`, `capture_mhtml`, `print_pdf`, `get_downloads`) automatically register their files and return an `artifactUri` for instant MCP retrieval.
- **Network Log Filtering** — `get_network_log` now accepts `status`, `failedOnly`, and `urlPattern` filters to quickly isolate errors.
- **DOM Guard** — `get_dom` accepts optional `maxLength` to protect token context from massive DOM trees.
- **Agent Recipes** — added `llms.txt` with end-to-end prompt patterns and workflows for coding agents.
- **Console Fix** — `get_console_messages` level filtering now properly includes assert failures and unhandled exceptions under `error`, and handles both `warn` and `warning`.
- **CI Matrix** — automated testing across both Node 20 and Node 22 on Ubuntu (Xvfb), Windows, and macOS.
- Surface: **88 tools · 9 resources · 6 prompts**.

## 1.10.0

### Features
- **`emulate_network`** — offline, latency, and download/upload throughput. `clear` restores a normal network.
- **`select_option`** — choose a `<select>` option by value or visible label.
- **`set_window_bounds`** — move or resize a `BrowserWindow` (`inspectMain`). Omitted fields stay unchanged. Does not show a hidden window.
- **`print_pdf`** — write the page to a PDF via `Page.printToPDF`.
- Surface: **88 tools · 7 resources · 6 prompts**.

## 1.9.4

### Fixes
- **`set_permission`** also calls `Browser.grantPermissions` and returns the page permission state as `checked`.
- **`set_clipboard` / `get_clipboard`** read and write a PNG via `imageDataUrl`, in addition to text.
- **`drag`** sends an HTML5 drag with `text/plain` on `dataTransfer`, so a `drop` listener receives the payload.

## 1.9.3

### Docs
- Replaced `assets/logo.png`. The old file had a checkerboard painted into the pixels. The new mark is a transparent PNG rendered from `assets/logo.svg`.
- README header is a logo, badge row, and a See / Drive / Inspect board. Tool lists stay in headed tables so npm does not drop rows.

## 1.9.2

### Docs
- README has a Changelog section that lists 1.9.2 through 1.6.0 and links to this file on GitHub.

## 1.9.1

### Docs
- README renders on npm as headed sections instead of one table with empty category rows. Adds the logo, a short badge row, and the full tool list under Connect, See, Act, Page state, Network, Profile, and Main process.

## 1.9.0

### Features — session quick wins
- **`delete_cookie`** — remove a cookie by name (`Network.deleteCookies`).
- **`hover`** — move the pointer over a CSS selector without clicking.
- **`focus_window`** — show and focus a `BrowserWindow` (`inspectMain`). `show: false` focuses without showing a hidden window.
- **`get_clipboard` / `set_clipboard`** — OS clipboard text (`inspectMain`).
- **`get_downloads`** — arm `will-download` on every webContents session, save into a directory, and report `savePath` (`inspectMain`). Optional `url` starts a download on the first session.
- **`scroll`** — wheel a page or element, or scroll a selector into view.
- **`drag`** — press, move, and release between two selectors.
- **`set_permission`** — allow or deny Electron permission prompts (`notifications`, `media`, `geolocation`, …) on every session (`inspectMain`). Unlisted permissions are denied once the handler is installed.
- Prompts `debug_blank_window`, `find_renderer_exception`, `ui_smoke_check`, and `attach_and_screenshot` now start from `vision` / `assert_ui` instead of a screenshot-only loop.
- Surface: **84 tools · 7 resources · 6 prompts**.

## 1.8.0

### Features — accessibility act + network control
- **`click_ax` / `type_ax`** — click or type by accessibility name and role.
- **`network_stub` / `clear_network_stubs`** — Fetch interception (fulfill or fail by `urlPattern`).
- **`wait_network_idle`** — wait until the network buffer is quiet.
- **`export_har`** — write the buffered network log as HAR 1.2.
- **`handle_dialog`** — auto accept or dismiss JavaScript dialogs.
- **`highlight`** — scroll a selector into view and paint a CDP overlay.
- **`assert_ui`** — structured url / title / text / selector / expression checks.
- **`open_deep_link`** — emit `open-url` and `second-instance` (requires `inspectMain`). Returns the URL app listeners recorded and mirrors it to `window.__DEEP_LINK__`.
- Prompt **`ax_then_assert`** — snapshot → click_ax/type_ax → assert_ui.
- Surface: **75 tools · 7 resources · 6 prompts**.

## 1.7.0

### Features — next creative ten
- **`start_coverage` / `stop_coverage`** — V8 precise JS coverage (+ optional CSS rule usage).
- **`set_file_input`** — `DOM.setFileInputFiles` for `<input type=file>`.
- **`emulate`** — device metrics / UA / geolocation / media (or `clear`).
- **`start_screencast` / `stop_screencast`** — bounded `Page.startScreencast` frame buffer.
- **`set_breakpoint` / `remove_breakpoint`** — `Debugger.setBreakpointByUrl`.
- **`resolve_stack`** — map frames to source snippets.
- **`perf_audit`** — Lighthouse-lite (metrics + nav/paint timing + Audits buffer).
- **`capture_mhtml`** — `Page.captureSnapshot` MHTML artifact.
- **`virtual_clock`** — `Emulation.setVirtualTimePolicy`.
- **`webcontents_topology`** — BrowserWindow / webContents ↔ CDP target map.
- Prompt **`vision_then_act`** — vision → snapshot → act → verify agent loop.
- Surface: **65 tools · 7 resources · 5 prompts**.

### Docs
- npm install / `npx electron-debug-mcp` quick start; cheatsheet for vision loop + new tools.

## 1.6.0

### Features — creative power tools
- **`snapshot`** — CDP accessibility tree (`Accessibility.getFullAXTree`).
- **`vision`** — one-shot screenshot + page + console errors + network failures (image + JSON).
- **`get_response_body`** — `Network.getResponseBody` by `requestId` (buffers now record `loadingFinished`).
- **`block_urls`** / **`set_extra_headers`** — Network request shaping.
- **`get_performance_metrics`** — `Performance.getMetrics`.
- **`start_cpu_profile`** / **`stop_cpu_profile`** / **`heap_snapshot`** — V8 Profiler + HeapProfiler artifacts.
- **`main_state`** — Electron windows / paths / versions / metrics via `evaluate_main`.
- **`ipc_tap`** / **`get_ipc_log`** — main-process IPC observability (requires `inspectMain`).
- **`diff_screenshot`** — baseline vs current PNG (exact + byte similarity).
- **`get_audit_issues`** — Chromium Audits domain buffer (enabled with monitoring).
- **`find_installed_apps`** — scan common install locations for packaged Electron apps.
- Surface: **52 tools · 7 resources · 4 prompts**.

### Hardening
- CDP power tools wrap calls with timeouts; CPU profile / tracing abandoned on `stop_app` / crash via `registerProcessCleanup`.
- `snapshot` caps node count; `vision` soft-fails page/screenshot; heap waits on progress + rejects empty snapshots.
- `diff_screenshot` validates PNG magic; IPC tap is defensive per-webContents; installed-app scan is bounded.
- Smoke soft-skips flaky creative tools and cleans temp profile/heap/diff artifacts.
- Per-command CDP timeouts (`CDP_COMMAND_TIMEOUT_MS`) with transport-only reconnect; late connect sockets closed; `/json/list` uses `AbortSignal.timeout`.
- Default debug/inspect ports via `allocateLocalPort`; process ids include a random suffix to avoid collisions.
- CPU profile start is serialized (`starting` lock); stop keeps the session on failure so callers can retry; cleanup stops Profiler on forget.
- Heap snapshot binds listeners on the same CDP client that sends `takeHeapSnapshot`; disables HeapProfiler in `finally`.
- `main_state` / `ipc_tap` throw on main-process `ok: false`; IPC tap sets the installed flag before wiring listeners.
- Main-process evaluates load Electron via `require` when present, else `_linkedBinding` (`app` / `BrowserWindow`) for CDP’s `browser_init` inspect context; `ipc_tap` treats `ipcMain` as optional.
- Smoke uses a shared `finally` for stop/detach/temp cleanup; CPU/diff/heap soft paths clean artifacts even on failure.

## 1.5.1

### Fixes
- **`inspectMain` / `evaluate_main`** — allocate a pinned `--inspect` port and merge the main-process `node` target (Chromium’s remote-debugging port never listed it when using `--inspect=0`).
- **Session cleanup** — remove stopped/crashed sessions from the managed map; abandon in-progress CDP traces on stop/exit; make `stop_app` idempotent.
- **`reload`** — only reloads page targets (skips the Node inspect target).
- **`resume`** — calls `Debugger.disable` after resume so screenshots/input are not blocked.
- **Path realpath** — canonicalize output/app paths via ancestor `realpath` so macOS `/tmp`→`/private/tmp` (and `/etc`→`/private/etc`) matches allow/block lists.
- **Headless fixture** — smoke fixture shows a window only when `CI` **and** `DISPLAY` are set; `paintWhenInitiallyHidden` keeps CDP screenshots working headless on Windows/macOS.

### Features
- **`doctor`** — local env health JSON (package version, Node, platform, Electron binary resolve, env flags, managed process count, optional free-port sample).
- **`electron://server`** — read-only resource for package version, uptime, Node/platform, and capability counts without calling a tool.
- Shared **`SERVER_VERSION`** from `package.json` for McpServer + `doctor`.
- Prompt **`attach_and_screenshot`** (`processId?` / `debugPort?`) — find/attach → screenshot + console errors.
- Surface: **37 tools · 7 resources · 4 prompts**.

### Tests & CI
- Expanded E2E smoke: `inspectMain`, navigate/reload/pause/resume/cdp/`get_logs`, all resources, real discover ports, post-stop cleanup.
- Smoke hardens: ≥ required tools/prompts (incl. `doctor` + `attach_and_screenshot`), `attach_by_pid` must succeed, cookies via `http://`, `set_console_live` asserts MCP log notifications.
- Wired `monitor.test.mjs` into `npm test`; unit tests for `preferAppTarget` / `allocateLocalPort` / delete-on-stop / realpath-aware paths.
- CI matrix: Ubuntu + Xvfb, Windows, and macOS; Node 22; `typecheck` + `npm pack --dry-run`.

### Packaging & security
- Package `files` / `.npmignore` / repository metadata; `prepublishOnly` builds before publish.
- `electron` moved to `optionalDependencies` (attach-only installs can use `--omit=optional`).
- Broader output-path blocklist (`.aws`, `.gnupg`, …) + symlink-ancestor resolution.

### Docs
- README refreshed for v1.5 behavior (inspectMain, cleanup, CI platforms, troubleshooting).
- Cheatsheet: `doctor` + `attach_and_screenshot` + `electron://server`; `npm run doctor` CLI; example checklist `examples/doctor-checklist.md`; `CONTRIBUTING.md`.

## 1.5.0

- Element screenshots (`selector` clip), cookies/storage tools, CDP tracing, `attach_by_pid` / `find_apps`, UI automation (`wait_for`, click/type/press), 36 tools · 6 resources · 3 prompts.
