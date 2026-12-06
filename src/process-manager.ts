import { type ChildProcess, execFile, spawn } from "child_process";
import CDP from "chrome-remote-interface";
import * as crypto from "crypto";
import * as fs from "fs";
import { createRequire } from "module";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { promisify } from "util";
import { processEvents } from "./events.js";
import { log } from "./log.js";
import {
	assertAppPathAllowed,
	getAllowedRoots,
	isPathInside,
	resolveOutputPath,
	validateExtraArgs,
	validateOutputPath,
} from "./security/paths.js";
import {
	redactSecretsDeep,
	redactSecretsString,
	resolveSecretPlaceholders,
} from "./security/secrets.js";

export {
	assertAppPathAllowed,
	getAllowedRoots,
	isPathInside,
	resolveOutputPath,
	validateExtraArgs,
	validateOutputPath,
	redactSecretsDeep,
	redactSecretsString,
	resolveSecretPlaceholders,
};

/** Default budget for a single CDP command / connect / target list fetch. */
export const CDP_COMMAND_TIMEOUT_MS = 20_000;
export const CDP_CONNECT_TIMEOUT_MS = 10_000;
export const CDP_TARGET_LIST_TIMEOUT_MS = 5_000;

const require = createRequire(import.meta.url);
const execFileAsync = promisify(execFile);

const RE_ELECTRON_CMD = /(?:^|[\\/\s])electron(?:\.exe)?(?:\s|$)|Electron\.app|\belectron\b/i;
const RE_HELPER_PROC = /--type=|zygote|gpu-process|utility/i;
const RE_LIKELY_MAIN = /main|electron/i;
const RE_DEBUG_PORT = /--remote-debugging-port(?:=|\s+)(\d+)|remote-debugging-port[=:](\d+)/i;
const RE_INSPECT_PORT = /--inspect(?:=|\s+)(\d+)/i;


const MAX_LOG_CHUNKS = 2000;
const MAX_CONSOLE = 500;
const MAX_NETWORK = 500;

export interface CDPTarget {
	id: string;
	type: string;
	title: string;
	url: string;
	webSocketDebuggerUrl?: string;
	devtoolsFrontendUrl?: string;
	/**
	 * Host port that serves this target's CDP endpoint. Page targets use the
	 * Chromium `--remote-debugging-port`; main-process `node` targets use the
	 * separate `--inspect` port. Defaults to the process debugPort when unset.
	 */
	port?: number;
}

export interface ConsoleMessage {
	timestamp: string;
	targetId: string;
	level: string;
	text: string;
	source: "console" | "log" | "exception";
}

export interface NetworkEntry {
	timestamp: string;
	targetId: string;
	requestId: string;
	method?: string;
	url?: string;
	status?: number;
	mimeType?: string;
	type?: string;
	event: "request" | "response" | "failed" | "finished";
	errorText?: string;
}

export interface IpcEntry {
	timestamp: string;
	direction: "renderer->main" | "main->renderer" | "handle" | "unknown";
	channel: string;
	argsPreview: string;
}

export interface AuditIssue {
	timestamp: string;
	targetId: string;
	code: string;
	details?: unknown;
}

export interface ElectronProcess {
	id: string;
	process?: ChildProcess;
	attached: boolean;
	name: string;
	status: "running" | "stopped" | "crashed";
	pid?: number;
	debugPort?: number;
	/** Node inspector port from `--inspect` when started with inspectMain. */
	inspectPort?: number;
	startTime: Date;
	logs: string[];
	appPath: string;
	consoleMessages: ConsoleMessage[];
	networkEntries: NetworkEntry[];
	ipcEntries: IpcEntry[];
	auditIssues: AuditIssue[];
	cdpClient?: CDP.Client;
	cdpTargetId?: string;
	monitorClients: Map<string, CDP.Client>;
	/**
	 * Targets that could not be monitored, so they are not retried on every
	 * pass. `monitorClients` cannot carry this: a skipped target has no client,
	 * so without a separate record `ensureMonitoring` re-attempts it — and
	 * re-pays its timeout — on every call that refreshes monitoring.
	 */
	unmonitorableTargets: Set<string>;
	/** Targets currently being attached for monitoring (prevents parallel attach races). */
	inFlightMonitorTargets: Set<string>;
	redactedSecrets: Set<string>;
	targets?: CDPTarget[];
	lastTargetUpdate?: Date;
	axRefMap?: Map<string, number>;
	/** Timestamp (ms) of last tool/CDP activity for optional idle-timeout reaping. */
	lastActivityAt?: number;
	/** Set while stopElectronApp is terminating this process so exit handler does not emit a false crash. */
	stopping?: boolean;
}

/** Allocate an ephemeral TCP port on 127.0.0.1 that we can bind right now. */
export async function allocateLocalPort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const srv = net.createServer();
		srv.unref();
		srv.on("error", reject);
		srv.listen({ host: "127.0.0.1", port: 0 }, () => {
			const addr = srv.address();
			const port =
				addr && typeof addr === "object" ? addr.port : 0;
			srv.close((err) => {
				if (err) reject(err);
				else if (!port) reject(new Error("Failed to allocate local port"));
				else resolve(port);
			});
		});
	});
}

export interface ElectronDebugInfo {
	id: string;
	name: string;
	status: ElectronProcess["status"];
	attached: boolean;
	pid?: number;
	debugPort?: number;
	startTime: Date;
	appPath: string;
	targetSummary: {
		pages: number;
		workers: number;
		browser: number;
		other: number;
	};
	webContents: Array<{
		id: number;
		url: string;
		title: string;
		type: string;
		role: "page" | "worker" | "browser" | "other";
		debuggable: boolean;
		debugPort?: number;
		targetId?: string;
	}>;
	recentConsoleErrors: ConsoleMessage[];
}

const electronProcesses = new Map<string, ElectronProcess>();

/**
 * Whether a target is the DevTools front-end rather than the app under test.
 *
 * Opening DevTools adds a `devtools://` page to the target list, and it is
 * frequently FIRST — so a picker that takes the first page target drives the
 * debugger's own UI instead of the application, and monitoring it fills the
 * console buffer with DevTools' internal warnings rather than the app's.
 *
 * @param target The CDP target to classify.
 * @returns True when the target is a DevTools front-end page.
 */
export function isDevToolsTarget(target: { url?: string }): boolean {
	return (target.url ?? "").startsWith("devtools://");
}

/**
 * Pick the application target out of a set of equally valid candidates.
 *
 * Shared by every picker so the preference cannot be applied in one selection
 * path and silently missed in another — which is exactly what happened when it
 * lived only in {@link pickPageTarget} and `role: "page"` went through
 * {@link pickTargetByRole} instead.
 *
 * Falls back to the first candidate rather than rejecting a DevTools-only
 * list: preferring the app must not mean refusing to work when there is no
 * app target to prefer.
 *
 * @param candidates Targets already filtered to the requested role.
 * @returns The first non-DevTools candidate, else the first candidate.
 */
export function preferAppTarget<T extends { url?: string }>(
	candidates: T[],
): T | undefined {
	return candidates.find((t) => !isDevToolsTarget(t)) ?? candidates[0];
}

export function classifyTargetRole(
	type: string,
): "page" | "worker" | "browser" | "other" {
	if (type === "page") return "page";
	if (type === "worker" || type === "service_worker") return "worker";
	if (type === "browser") return "browser";
	return "other";
}

/**
 * Resolve a path that may not exist yet, following symlinks on every existing
 * ancestor so a symlink escape (e.g. `outdir -> /etc`) cannot bypass the
 * blocklist / allowlist checks. Also needed on macOS where `/tmp` → `/private/tmp`
 * and `/etc` → `/private/etc`.
 */
// Path sandboxing and extraArgs validation live in ./security/paths.ts
// and are re-exported above for backward compatibility.

export function getElectronExecutablePath(): string {
	if (process.env.ELECTRON_PATH && fs.existsSync(process.env.ELECTRON_PATH)) {
		return process.env.ELECTRON_PATH;
	}

	const installHint =
		"Electron binary is not installed. From the repo root run: npm run ensure-electron   (or: .\\scripts\\fix-electron.cmd)";

	// Prefer path.txt — require('electron') throws on incomplete installs.
	try {
		const electronPkgDir = path.dirname(
			require.resolve("electron/package.json"),
		);
		const pathTxt = path.join(electronPkgDir, "path.txt");
		if (fs.existsSync(pathTxt)) {
			const rel = fs.readFileSync(pathTxt, "utf8").trim();
			const candidate = path.join(electronPkgDir, "dist", rel);
			if (fs.existsSync(candidate)) {
				return candidate;
			}
		}

		const winExe = path.join(electronPkgDir, "dist", "electron.exe");
		if (fs.existsSync(winExe)) {
			return winExe;
		}
		const nixBin = path.join(electronPkgDir, "dist", "electron");
		if (fs.existsSync(nixBin)) {
			return nixBin;
		}
	} catch {
		// fall through
	}

	try {
		const fromPackage = require("electron") as string;
		if (fromPackage && fs.existsSync(fromPackage)) {
			return fromPackage;
		}
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		throw new Error(`${message}\n${installHint}`);
	}

	throw new Error(installHint);
}

export async function waitForDebugPort(
	port: number,
	timeoutMs = 20000,
	signal?: AbortSignal,
): Promise<void> {
	const started = Date.now();
	let lastError: unknown;

	while (Date.now() - started < timeoutMs) {
		if (signal?.aborted) {
			throw new Error(`Aborted waiting for debug port ${port}`);
		}
		const remaining = Math.max(100, timeoutMs - (Date.now() - started));
		try {
			const reqSignal = signal
				? AbortSignal.any([signal, AbortSignal.timeout(Math.min(1500, remaining))])
				: AbortSignal.timeout(Math.min(1500, remaining));
			const response = await fetch(`http://127.0.0.1:${port}/json/version`, {
				signal: reqSignal,
			});
			if (response.ok) {
				return;
			}
			lastError = new Error(`HTTP ${response.status}`);
		} catch (err) {
			if (signal?.aborted) {
				throw new Error(`Aborted waiting for debug port ${port}`);
			}
			lastError = err;
		}
		await new Promise((resolve) => setTimeout(resolve, 250));
	}

	throw new Error(
		`Debug port ${port} did not become ready within ${timeoutMs}ms: ${
			lastError instanceof Error ? lastError.message : String(lastError)
		}`,
	);
}

/**
 * How long a single probe waits, in total, before giving up on a port.
 *
 * A closed port is refused by the OS immediately, so this budget only ever
 * applies to a port that ACCEPTED the connection and then failed to speak
 * HTTP — a WebSocket-only listener, say, or a dev server still starting up.
 * `fetch` has no timeout of its own there: undici falls back to a 5-minute
 * headers timeout, which is long enough that the scan reads as a hung server
 * and the MCP client gives up on it first.
 *
 * This is a WHOLE-PROBE budget, not a per-request one. A probe makes two
 * sequential requests, so giving each its own timeout would let a single port
 * consume twice the advertised bound — and discovery awaits each batch, so
 * that doubling lands straight on the total scan time.
 */
export const PROBE_TIMEOUT_MS = 1000;

/**
 * How many ports {@link discoverDebugPorts} probes at once.
 *
 * Bounded rather than unlimited so that scanning a wide range does not open
 * hundreds of sockets simultaneously and run into the per-process descriptor
 * limit.
 */
export const PROBE_CONCURRENCY = 32;

export async function probeDebugPort(
	port: number,
	timeoutMs = PROBE_TIMEOUT_MS,
): Promise<{
	port: number;
	ok: boolean;
	version?: unknown;
	targets?: CDPTarget[];
	error?: string;
}> {
	// One deadline for the whole probe, started before the first request and
	// shared by the second. Reading and parsing the version body happens on this
	// clock too, so the port cannot spend the budget twice.
	const deadline = AbortSignal.timeout(timeoutMs);
	try {
		const versionRes = await fetch(`http://127.0.0.1:${port}/json/version`, {
			signal: deadline,
		});
		if (!versionRes.ok) {
			return { port, ok: false, error: `HTTP ${versionRes.status}` };
		}
		const version = await versionRes.json();
		const listRes = await fetch(`http://127.0.0.1:${port}/json/list`, {
			signal: deadline,
		});
		const targets = listRes.ok ? ((await listRes.json()) as CDPTarget[]) : [];
		return { port, ok: true, version, targets };
	} catch (err) {
		return {
			port,
			ok: false,
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

export async function discoverDebugPorts(
	startPort = 9222,
	endPort = 9235,
): Promise<Array<{ port: number; version?: unknown; targetCount: number }>> {
	const ports = [];
	for (let port = startPort; port <= endPort; port++) {
		ports.push(port);
	}

	// Probed in bounded batches rather than one at a time. A serial scan pays
	// every unreachable port's timeout end to end, so one silent port in a wide
	// range is enough to push the whole call past the caller's patience.
	const found = [];
	for (let i = 0; i < ports.length; i += PROBE_CONCURRENCY) {
		const batch = await Promise.all(
			ports.slice(i, i + PROBE_CONCURRENCY).map((port) => probeDebugPort(port)),
		);
		for (const probe of batch) {
			if (probe.ok) {
				found.push({
					port: probe.port,
					version: probe.version,
					targetCount: probe.targets?.length ?? 0,
				});
			}
		}
	}
	return found;
}

export function pushCapped<T>(arr: T[], item: T, max: number): void {
	arr.push(item);
	const excess = arr.length - max;
	if (excess > 0) {
		if (excess === 1) {
			arr.shift();
		} else {
			arr.splice(0, excess);
		}
	}
}


// Secret placeholder resolution & redaction live in ./security/secrets.ts
// and are re-exported above for backward compatibility.

export function createProcessRecord(
	partial: Omit<
		ElectronProcess,
		| "consoleMessages"
		| "networkEntries"
		| "ipcEntries"
		| "auditIssues"
		| "monitorClients"
		| "unmonitorableTargets"
		| "inFlightMonitorTargets"
		| "logs"
		| "redactedSecrets"
	> & {
		logs?: string[];
	},
): ElectronProcess {
	return {
		...partial,
		logs: partial.logs ?? [],
		consoleMessages: [],
		networkEntries: [],
		ipcEntries: [],
		auditIssues: [],
		monitorClients: new Map(),
		unmonitorableTargets: new Set(),
		inFlightMonitorTargets: new Set(),
		redactedSecrets: new Set(),
		axRefMap: new Map(),
		lastActivityAt: Date.now(),
	};
}

export function listProcesses(): Array<{
	id: string;
	name: string;
	status: ElectronProcess["status"];
	attached: boolean;
	pid?: number;
	debugPort?: number;
	inspectPort?: number;
	startTime: Date;
	appPath: string;
	targetCount: number;
	consoleCount: number;
	networkCount: number;
}> {
	return Array.from(electronProcesses.entries()).map(([id, proc]) => ({
		id,
		name: proc.name,
		status: proc.status,
		attached: proc.attached,
		pid: proc.pid,
		debugPort: proc.debugPort,
		inspectPort: proc.inspectPort,
		startTime: proc.startTime,
		appPath: proc.appPath,
		targetCount: proc.targets?.length ?? 0,
		consoleCount: proc.consoleMessages.length,
		networkCount: proc.networkEntries.length,
	}));
}

export function getProcess(id: string): ElectronProcess | undefined {
	return electronProcesses.get(id);
}

export function getAllProcesses(): Map<string, ElectronProcess> {
	return electronProcesses;
}

function wireChildProcess(
	electronProcess: ElectronProcess,
	child: ChildProcess,
): void {
	const appendLog = (chunk: Buffer, stream: "stdout" | "stderr") => {
		const text = chunk.toString();
		pushCapped(electronProcess.logs, text, MAX_LOG_CHUNKS);
		log.info(`[${electronProcess.id}:${stream}] ${text.trimEnd()}`);
	};

	child.stdout?.on("data", (data: Buffer) => appendLog(data, "stdout"));
	child.stderr?.on("data", (data: Buffer) => appendLog(data, "stderr"));

	child.on("error", (err) => {
		electronProcess.status = "crashed";
		log.error(`[${electronProcess.id}] Failed to start:`, err);
		processEvents.emitEvent({
			type: "process_crashed",
			processId: electronProcess.id,
			detail: err.message,
		});
		forgetProcess(electronProcess.id);
	});

	child.on("exit", (code) => {
		if (electronProcess.stopping) {
			electronProcess.status = "stopped";
			log.info(`[${electronProcess.id}] Process stopped (exit code ${code})`);
			forgetProcess(electronProcess.id);
			return;
		}
		electronProcess.status = code === 0 ? "stopped" : "crashed";
		log.info(`[${electronProcess.id}] Process exited with code ${code}`);
		processEvents.emitEvent({
			type: code === 0 ? "process_stopped" : "process_crashed",
			processId: electronProcess.id,
			detail: `exit code ${code}`,
		});
		forgetProcess(electronProcess.id);
	});
}

export async function startElectronApp(
	appPath: string,
	debugPort?: number,
	extraArgs: string[] = [],
	options: { inspectMain?: boolean } = {},
): Promise<ElectronProcess> {
	const resolvedAppPath = assertAppPathAllowed(appPath);
	if (!fs.existsSync(resolvedAppPath)) {
		throw new Error(`App path does not exist: ${resolvedAppPath}`);
	}
	const safeExtraArgs = validateExtraArgs(extraArgs);

	const id = `electron-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
	// Bind a real free port when the caller did not pin one (avoids random
	// collisions with Hyper-V excluded ranges / concurrent starts).
	const port = debugPort ?? (await allocateLocalPort());

	const autoArgs: string[] = [];
	if (
		process.env.ELECTRON_MCP_NO_SANDBOX === "1" ||
		process.env.CI === "true" ||
		(process.platform === "linux" &&
			!process.env.DISPLAY &&
			!process.env.WAYLAND_DISPLAY)
	) {
		autoArgs.push("--no-sandbox");
	}
	// Main-process Node inspector is a *separate* CDP endpoint from Chromium's
	// --remote-debugging-port. Pin a concrete port so we can merge its `node`
	// target into the session and drive evaluate_main.
	let inspectPort: number | undefined;
	if (options.inspectMain) {
		inspectPort = await allocateLocalPort();
		autoArgs.push(`--inspect=${inspectPort}`);
	}

	const args = [
		`--remote-debugging-port=${port}`,
		"--enable-logging",
		"--disable-gpu",
		...autoArgs,
		...safeExtraArgs,
		resolvedAppPath,
	];

	const electronPath = getElectronExecutablePath();
	log.info(
		`Starting ${resolvedAppPath} via ${electronPath} on port ${port}` +
			(inspectPort ? ` (inspect=${inspectPort})` : ""),
	);

	const electronProc = spawn(electronPath, args, {
		stdio: ["ignore", "pipe", "pipe"],
		env: {
			...process.env,
			ELECTRON_ENABLE_LOGGING: "1",
			// Prevent Windows console QuickEdit freezes when launched from a terminal.
			ELECTRON_NO_ATTACH_CONSOLE: "1",
		},
		windowsHide: true,
	});

	const electronProcess = createProcessRecord({
		id,
		process: electronProc,
		attached: false,
		name: path.basename(resolvedAppPath),
		status: "running",
		pid: electronProc.pid,
		debugPort: port,
		inspectPort,
		startTime: new Date(),
		appPath: resolvedAppPath,
	});

	wireChildProcess(electronProcess, electronProc);
	electronProcesses.set(id, electronProcess);

	// Fail fast if Electron exits before the debug port opens (common when
	// the binary failed to download under npm allowScripts).
	const abortWait = new AbortController();
	let onEarlyExit: ((code: number | null) => void) | undefined;
	const earlyExit = new Promise<never>((_, reject) => {
		onEarlyExit = (code: number | null) => {
			abortWait.abort();
			const tail = electronProcess.logs.slice(-20).join("");
			reject(
				new Error(
					`Electron exited early with code ${code} before debug port ${port} was ready.${
						tail ? `\n--- output ---\n${tail}` : ""
					}`,
				),
			);
		};
		electronProc.once("exit", onEarlyExit);
	});

	try {
		await Promise.race([waitForDebugPort(port, 20000, abortWait.signal), earlyExit]);
		if (inspectPort) {
			// Inspect comes up with the main process; don't fail start if it's slow —
			// updateCDPTargets will retry merging node targets later.
			try {
				await Promise.race([waitForDebugPort(inspectPort, 5000, abortWait.signal), earlyExit]);
			} catch (err) {
				log.warn(
					`[${id}] inspect port ${inspectPort} not ready yet:`,
					err,
				);
			}
		}
		if (onEarlyExit) {
			electronProc.off("exit", onEarlyExit);
		}
		await updateCDPTargets(electronProcess);
		await ensureMonitoring(electronProcess);
	} catch (err) {
		if (onEarlyExit) {
			electronProc.off("exit", onEarlyExit);
		}
		if (electronProc.exitCode != null || electronProcess.status !== "running") {
			electronProcesses.delete(id);
			throw err;
		}
		log.warn(`[${id}] App started but CDP is not ready yet:`, err);
	}

	processEvents.emitEvent({ type: "process_started", processId: id });
	return electronProcess;
}

export async function attachToDebugPort(
	debugPort: number,
	name?: string,
): Promise<ElectronProcess> {
	const existing = Array.from(electronProcesses.values()).find(
		(p) => p.debugPort === debugPort && p.status === "running",
	);
	if (existing) {
		return existing;
	}

	await waitForDebugPort(debugPort, 5000);
	const probe = await probeDebugPort(debugPort);
	if (!probe.ok) {
		throw new Error(
			`Nothing listening on debug port ${debugPort}: ${probe.error}`,
		);
	}

	const id = `attached-${debugPort}-${Date.now()}`;
	const electronProcess = createProcessRecord({
		id,
		attached: true,
		name: name ?? `attached:${debugPort}`,
		status: "running",
		debugPort,
		startTime: new Date(),
		appPath: `attach://127.0.0.1:${debugPort}`,
	});

	electronProcess.targets = probe.targets ?? [];
	electronProcess.lastTargetUpdate = new Date();
	electronProcesses.set(id, electronProcess);

	await ensureMonitoring(electronProcess);
	processEvents.emitEvent({ type: "process_attached", processId: id });
	return electronProcess;
}

async function closeClient(client?: CDP.Client): Promise<void> {
	if (!client) return;
	try {
		await client.close();
	} catch (err) {
		log.error("Error closing CDP client:", err);
	}
}

async function closeAllClients(
	electronProcess: ElectronProcess,
): Promise<void> {
	await closeClient(electronProcess.cdpClient);
	electronProcess.cdpClient = undefined;
	electronProcess.cdpTargetId = undefined;

	for (const [, client] of electronProcess.monitorClients) {
		await closeClient(client);
	}
	electronProcess.monitorClients.clear();
}

async function killProcessTree(pid: number): Promise<void> {
	if (process.platform === "win32") {
		try {
			await execFileAsync("taskkill", ["/PID", String(pid), "/T", "/F"]);
			return;
		} catch (err) {
			log.warn(`taskkill failed for pid ${pid}:`, err);
		}
	}

	const signalGroupOrPid = (sig: NodeJS.Signals) => {
		try {
			process.kill(-pid, sig);
		} catch {
			// not a process group leader or already gone
		}
		try {
			process.kill(pid, sig);
		} catch {
			// already gone
		}
	};

	signalGroupOrPid("SIGTERM");
	await new Promise((r) => setTimeout(r, 400));
	signalGroupOrPid("SIGKILL");
}

export async function stopElectronApp(id: string): Promise<boolean> {
	const electronProcess = electronProcesses.get(id);
	if (!electronProcess) {
		// Already removed by exit/error cleanup (forgetProcess) — treat as stopped.
		return true;
	}

	electronProcess.stopping = true;
	runProcessCleanup(id);
	await closeAllClients(electronProcess);

	if (electronProcess.attached) {
		// Attached sessions are not owned — just detach bookkeeping.
		electronProcess.status = "stopped";
		processEvents.emitEvent({
			type: "process_stopped",
			processId: id,
			detail: "detached",
		});
		electronProcesses.delete(id);
		return true;
	}

	if (electronProcess.status === "running" && electronProcess.pid) {
		if (process.platform === "win32") {
			// On Windows, child.kill("SIGTERM") terminates only the parent PID via
			// TerminateProcess and orphans renderer/GPU children; use taskkill /T /F.
			await killProcessTree(electronProcess.pid);
		} else {
			if (electronProcess.process && !electronProcess.process.killed) {
				try {
					electronProcess.process.kill("SIGTERM");
				} catch {
					// ignore
				}
				await new Promise((r) => setTimeout(r, 500));
			}
			const stillAlive =
				electronProcess.status === "running" ||
				(electronProcess.process != null &&
					electronProcess.process.exitCode === null &&
					electronProcess.process.signalCode === null);
			if (stillAlive) {
				await killProcessTree(electronProcess.pid);
			}
		}
	}

	electronProcess.status = "stopped";
	processEvents.emitEvent({ type: "process_stopped", processId: id });
	// Child "exit" also calls forgetProcess; delete here so stop_app is
	// idempotent even if the process was already dead / never wired.
	electronProcesses.delete(id);
	return true;
}

/** Stop all owned (non-attached) Electron processes on MCP server shutdown. */
export async function stopAllManagedApps(): Promise<void> {
	const ids = Array.from(electronProcesses.values())
		.filter((p) => !p.attached)
		.map((p) => p.id);
	await Promise.allSettled(ids.map((id) => stopElectronApp(id)));
}

/** Update lastActivityAt timestamp for a managed process. */
export function touchProcessActivity(processId: string): void {
	const proc = electronProcesses.get(processId);
	if (proc) proc.lastActivityAt = Date.now();
}

/**
 * Stop any owned running Electron processes that have been idle longer than
 * `idleTimeoutMs`. Returns the IDs of reaped processes.
 */
export async function reapIdleProcesses(
	idleTimeoutMs: number,
	now = Date.now(),
): Promise<string[]> {
	if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) return [];
	const expiredIds: string[] = [];
	for (const proc of electronProcesses.values()) {
		if (proc.attached || proc.status !== "running") continue;
		const last = proc.lastActivityAt ?? proc.startTime.getTime();
		if (now - last >= idleTimeoutMs) {
			expiredIds.push(proc.id);
		}
	}
	for (const id of expiredIds) {
		log.info(`[${id}] Reaping idle Electron process (idle >= ${idleTimeoutMs}ms)`);
		await stopElectronApp(id).catch(() => {});
	}
	return expiredIds;
}

/**
 * Start a background idle reaper timer when `ELECTRON_MCP_IDLE_TIMEOUT_MS`
 * (or explicit `idleTimeoutMs`) is configured > 0. Returns a stop function.
 */
export function startIdleReaper(idleTimeoutMs?: number): () => void {
	const raw = idleTimeoutMs ?? Number(process.env.ELECTRON_MCP_IDLE_TIMEOUT_MS || "0");
	if (!Number.isFinite(raw) || raw <= 0) {
		return () => {};
	}
	const intervalMs = Math.max(5_000, Math.min(Math.floor(raw / 4), 60_000));
	const timer = setInterval(() => {
		void reapIdleProcesses(raw);
	}, intervalMs);
	timer.unref?.();
	return () => clearInterval(timer);
}

const inFlightTargetUpdates = new Map<string, Promise<CDPTarget[]>>();

export async function updateCDPTargets(
	electronProcess: ElectronProcess,
	force = false,
	ttlMs = 500
): Promise<CDPTarget[]> {
	if (!electronProcess.debugPort) {
		throw new Error("No debug port available for this Electron process");
	}

	const now = new Date();
	if (
		!force &&
		electronProcess.targets &&
		electronProcess.lastTargetUpdate &&
		now.getTime() - electronProcess.lastTargetUpdate.getTime() < ttlMs
	) {
		return electronProcess.targets;
	}

	const existing = inFlightTargetUpdates.get(electronProcess.id);
	if (existing) {
		return existing;
	}

	const updatePromise = (async () => {
		try {
			const response = await fetch(
				`http://127.0.0.1:${electronProcess.debugPort}/json/list`,
				{ signal: AbortSignal.timeout(CDP_TARGET_LIST_TIMEOUT_MS) },
			);
			if (!response.ok) {
				throw new Error(`Failed to get targets: ${response.statusText}`);
			}

			const pageTargets = ((await response.json()) as CDPTarget[]).map(
				(t) => ({
					...t,
					port: t.port ?? electronProcess.debugPort,
				}),
			);

			// Merge main-process node targets from the separate --inspect endpoint.
			let inspectTargets: CDPTarget[] = [];
			if (electronProcess.inspectPort) {
				try {
					const inspectRes = await fetch(
						`http://127.0.0.1:${electronProcess.inspectPort}/json/list`,
						{ signal: AbortSignal.timeout(CDP_TARGET_LIST_TIMEOUT_MS) },
					);
					if (inspectRes.ok) {
						inspectTargets = ((await inspectRes.json()) as CDPTarget[]).map(
							(t) => ({
								...t,
								// Node inspector sometimes omits type; treat as node.
								type: t.type || "node",
								port: electronProcess.inspectPort,
							}),
						);
					}
				} catch (err) {
					log.warn(
						`[${electronProcess.id}] Could not list inspect targets on ${electronProcess.inspectPort}:`,
						err,
					);
				}
			}

			if (inspectTargets.length === 0 && electronProcess.inspectPort && electronProcess.targets) {
				const prevNode = electronProcess.targets.filter((t) => t.type === "node" || t.port === electronProcess.inspectPort);
				if (prevNode.length > 0) inspectTargets = prevNode;
			}

			const seen = new Set(pageTargets.map((t) => t.id));
			const targets = [
				...pageTargets,
				...inspectTargets.filter((t) => !seen.has(t.id)),
			];
			const prev = electronProcess.targets?.map((t) => t.id).join(",") ?? "";
			electronProcess.targets = targets;
			electronProcess.lastTargetUpdate = new Date();
			const next = targets.map((t) => t.id).join(",");
			if (prev !== next) {
				processEvents.emitEvent({
					type: "targets_changed",
					processId: electronProcess.id,
					targetCount: targets.length,
				});
			}
			return targets;
		} finally {
			inFlightTargetUpdates.delete(electronProcess.id);
		}
	})();

	inFlightTargetUpdates.set(electronProcess.id, updatePromise);
	return updatePromise;
}

function wireMonitorEvents(
	electronProcess: ElectronProcess,
	targetId: string,
	client: CDP.Client,
): void {
	client.on("Runtime.consoleAPICalled", (params) => {
		try {
			const p = (params ?? {}) as {
				type?: string;
				args?: Array<{ value?: unknown; description?: string; type?: string }>;
			};
			const text = (p.args ?? [])
				.map((a) => {
					if (!a) return "";
					if (a.value !== undefined) return String(a.value);
					if (a.description) return a.description;
					return a.type ?? "";
				})
				.join(" ");
			const level = p.type ?? "log";
			pushCapped(
				electronProcess.consoleMessages,
				{
					timestamp: new Date().toISOString(),
					targetId,
					level,
					text,
					source: "console",
				},
				MAX_CONSOLE,
			);
			processEvents.emitEvent({
				type: "console",
				processId: electronProcess.id,
				targetId,
				level,
				text,
			});
		} catch (err) {
			log.warn(
				`[${electronProcess.id}] Error handling Runtime.consoleAPICalled:`,
				err,
			);
		}
	});

	client.on("Runtime.exceptionThrown", (params) => {
		try {
			const p = (params ?? {}) as {
				exceptionDetails?: {
					text?: string;
					exception?: { description?: string };
				};
			};
			const text =
				p.exceptionDetails?.exception?.description ||
				p.exceptionDetails?.text ||
				"exception";
			pushCapped(
				electronProcess.consoleMessages,
				{
					timestamp: new Date().toISOString(),
					targetId,
					level: "error",
					text,
					source: "exception",
				},
				MAX_CONSOLE,
			);
			processEvents.emitEvent({
				type: "console",
				processId: electronProcess.id,
				targetId,
				level: "error",
				text,
			});
		} catch (err) {
			log.warn(
				`[${electronProcess.id}] Error handling Runtime.exceptionThrown:`,
				err,
			);
		}
	});

	client.on("Log.entryAdded", (params) => {
		try {
			const p = (params ?? {}) as {
				entry?: { level?: string; text?: string };
			};
			const level = p.entry?.level ?? "log";
			const text = p.entry?.text ?? "";
			pushCapped(
				electronProcess.consoleMessages,
				{
					timestamp: new Date().toISOString(),
					targetId,
					level,
					text,
					source: "log",
				},
				MAX_CONSOLE,
			);
			processEvents.emitEvent({
				type: "console",
				processId: electronProcess.id,
				targetId,
				level,
				text,
			});
		} catch (err) {
			log.warn(`[${electronProcess.id}] Error handling Log.entryAdded:`, err);
		}
	});

	client.on("Network.requestWillBeSent", (params) => {
		try {
			const p = (params ?? {}) as {
				requestId?: string;
				request?: { url?: string; method?: string };
				type?: string;
			};
			if (!p.requestId) return;
			pushCapped(
				electronProcess.networkEntries,
				{
					timestamp: new Date().toISOString(),
					targetId,
					requestId: p.requestId,
					method: p.request?.method,
					url: p.request?.url,
					type: p.type,
					event: "request",
				},
				MAX_NETWORK,
			);
		} catch (err) {
			log.warn(
				`[${electronProcess.id}] Error handling Network.requestWillBeSent:`,
				err,
			);
		}
	});

	client.on("Network.responseReceived", (params) => {
		try {
			const p = (params ?? {}) as {
				requestId?: string;
				response?: { url?: string; status?: number; mimeType?: string };
				type?: string;
			};
			if (!p.requestId) return;
			pushCapped(
				electronProcess.networkEntries,
				{
					timestamp: new Date().toISOString(),
					targetId,
					requestId: p.requestId,
					url: p.response?.url,
					status: p.response?.status,
					mimeType: p.response?.mimeType,
					type: p.type,
					event: "response",
				},
				MAX_NETWORK,
			);
		} catch (err) {
			log.warn(
				`[${electronProcess.id}] Error handling Network.responseReceived:`,
				err,
			);
		}
	});

	client.on("Network.loadingFailed", (params) => {
		try {
			const p = (params ?? {}) as {
				requestId?: string;
				errorText?: string;
				type?: string;
			};
			if (!p.requestId) return;
			pushCapped(
				electronProcess.networkEntries,
				{
					timestamp: new Date().toISOString(),
					targetId,
					requestId: p.requestId,
					type: p.type,
					event: "failed",
					errorText: p.errorText,
				},
				MAX_NETWORK,
			);
		} catch (err) {
			log.warn(
				`[${electronProcess.id}] Error handling Network.loadingFailed:`,
				err,
			);
		}
	});

	client.on("Network.loadingFinished", (params) => {
		try {
			const p = (params ?? {}) as { requestId?: string; type?: string };
			if (!p.requestId) return;
			pushCapped(
				electronProcess.networkEntries,
				{
					timestamp: new Date().toISOString(),
					targetId,
					requestId: p.requestId,
					type: p.type,
					event: "finished",
				},
				MAX_NETWORK,
			);
		} catch (err) {
			log.warn(
				`[${electronProcess.id}] Error handling Network.loadingFinished:`,
				err,
			);
		}
	});

	client.on("Audits.issueAdded", (params) => {
		try {
			const issue = (params as { issue?: { code?: string; details?: unknown } })
				?.issue;
			if (!issue?.code) return;
			pushCapped(
				electronProcess.auditIssues,
				{
					timestamp: new Date().toISOString(),
					targetId,
					code: String(issue.code),
					details: issue.details,
				},
				MAX_CONSOLE,
			);
		} catch (err) {
			log.warn(`[${electronProcess.id}] Error handling Audits.issueAdded:`, err);
		}
	});
}

/**
 * How long each step of attaching monitoring to a single target may take.
 *
 * Not every target answers. A worker paused at start never responds to
 * `Runtime.enable` — the request does not fail, it simply never settles — so
 * an unbounded await parks the loop on it forever and `attach` never returns.
 * Monitoring is best-effort per target and already skips and logs on error, so
 * treating "never answered" as "failed" is the behaviour already intended.
 */
export const MONITOR_STEP_TIMEOUT_MS = 5000;

export async function ensureMonitoring(
	electronProcess: ElectronProcess,
	targetId?: string,
): Promise<void> {
	if (electronProcess.status !== "running" || !electronProcess.debugPort) {
		return;
	}

	await updateCDPTargets(electronProcess);
	const targets = targetId
		? (electronProcess.targets ?? []).filter((t) => t.id === targetId)
		: (electronProcess.targets ?? []).filter(
				(t) =>
					(t.type === "page" || Boolean(t.webSocketDebuggerUrl)) &&
					t.type !== "browser" &&
					// Main-process node targets are for evaluate_main, not page monitoring.
					t.type !== "node" &&
					// Its console is DevTools' own chatter, and it drowns the app's.
					!isDevToolsTarget(t),
			);

	for (const target of targets) {
		if (
			electronProcess.monitorClients.has(target.id) ||
			electronProcess.unmonitorableTargets.has(target.id) ||
			electronProcess.inFlightMonitorTargets.has(target.id)
		) {
			continue;
		}
		if (!target.webSocketDebuggerUrl) {
			continue;
		}

		electronProcess.inFlightMonitorTargets.add(target.id);
		try {
			// `withTimeout` races the connection, it cannot cancel it. If the
			// deadline wins, this promise may still resolve later with a live
			// client that nothing owns — a WebSocket held open for the life of the
			// process. Keep the handle so a late arrival can be closed.
			const targetPort =
				target.port ?? electronProcess.debugPort!;
			const connection = CDP({
				target: target.id,
				port: targetPort,
				host: "127.0.0.1",
			});
			let client: CDP.Client;
			try {
				client = await withTimeout(
					connection,
					MONITOR_STEP_TIMEOUT_MS,
					`CDP connect to target ${target.id}`,
				);
			} catch (err) {
				void connection.then(
					(late) => closeClient(late),
					() => {
						// Connection failed on its own; nothing to release.
					},
				);
				throw err;
			}
			try {
				wireMonitorEvents(electronProcess, target.id, client);
				await withTimeout(
					client.send("Runtime.enable"),
					MONITOR_STEP_TIMEOUT_MS,
					`Runtime.enable on target ${target.id}`,
				);
				try {
					await withTimeout(
						client.send("Log.enable"),
						MONITOR_STEP_TIMEOUT_MS,
						`Log.enable on target ${target.id}`,
					);
				} catch {
					// optional
				}
				try {
					await withTimeout(
						client.send("Network.enable"),
						MONITOR_STEP_TIMEOUT_MS,
						`Network.enable on target ${target.id}`,
					);
				} catch {
					// optional
				}
				try {
					await withTimeout(
						client.send("Audits.enable"),
						MONITOR_STEP_TIMEOUT_MS,
						`Audits.enable on target ${target.id}`,
					);
				} catch {
					// optional — older Chromium may lack Audits
				}
				try {
					await withTimeout(
						client.send("Page.enable"),
						MONITOR_STEP_TIMEOUT_MS,
						`Page.enable on target ${target.id}`,
					);
				} catch {
					// optional
				}
			} catch (err) {
				// Skipping this target: drop its socket rather than leaving a live
				// client for something we never finished wiring up.
				await closeClient(client);
				throw err;
			}
			electronProcess.monitorClients.set(target.id, client);
			// Prefer monitor client for subsequent commands on this target
			if (!electronProcess.cdpClient) {
				electronProcess.cdpClient = client;
				electronProcess.cdpTargetId = target.id;
			}
		} catch (err) {
			// Remember the failure. Retrying an unresponsive target on every pass
			// costs its full timeout each time, which turns a hang into a tax on
			// every tool call that refreshes monitoring.
			electronProcess.unmonitorableTargets.add(target.id);
			log.warn(
				`[${electronProcess.id}] Could not monitor target ${target.id}:`,
				err,
			);
		} finally {
			electronProcess.inFlightMonitorTargets.delete(target.id);
		}
	}
}

export async function connectToCDPTarget(
	electronProcess: ElectronProcess,
	targetId: string,
): Promise<CDP.Client> {
	if (!electronProcess.debugPort) {
		throw new Error("No debug port available for this Electron process");
	}

	const stale =
		!electronProcess.targets ||
		!electronProcess.lastTargetUpdate ||
		Date.now() - electronProcess.lastTargetUpdate.getTime() > 5000;

	if (stale) {
		await updateCDPTargets(electronProcess);
	}

	const target = electronProcess.targets?.find((t) => t.id === targetId);
	if (!target) {
		throw new Error(`Target ${targetId} not found`);
	}

	const monitored = electronProcess.monitorClients.get(targetId);
	if (monitored) {
		electronProcess.cdpClient = monitored;
		electronProcess.cdpTargetId = targetId;
		return monitored;
	}

	if (electronProcess.cdpClient && electronProcess.cdpTargetId === targetId) {
		return electronProcess.cdpClient;
	}

	if (
		electronProcess.cdpClient &&
		electronProcess.cdpTargetId &&
		!electronProcess.monitorClients.has(electronProcess.cdpTargetId)
	) {
		await closeClient(electronProcess.cdpClient);
	}

	const targetPort = target.port ?? electronProcess.debugPort;
	// Race connect against a deadline. CDP cannot cancel an in-flight
	// handshake, so a late winner must be closed to avoid leaking sockets.
	const connection = CDP({
		target: targetId,
		port: targetPort,
		host: "127.0.0.1",
	});
	let client: CDP.Client;
	try {
		client = await withTimeout(
			connection,
			CDP_CONNECT_TIMEOUT_MS,
			`CDP connect to target ${targetId}`,
		);
	} catch (err) {
		void connection.then((late) => closeClient(late)).catch(() => {
			/* ignore */
		});
		throw err;
	}

	electronProcess.cdpClient = client;
	electronProcess.cdpTargetId = targetId;
	return client;
}

/** True when a CDP failure looks like a dropped socket / closed connection. */
export function isCdpTransportError(err: unknown): boolean {
	const msg = err instanceof Error ? err.message : String(err);
	return /ECONNRESET|ECONNREFUSED|ENOTFOUND|EPIPE|socket|WebSocket|disconnected|connection closed|not open|TIMEDOUT|timed out|ETIMEDOUT/i.test(
		msg,
	);
}

/** Drop a possibly-wedged CDP client for `targetId` so the next call reconnects. */
function invalidateCdpClient(
	electronProcess: ElectronProcess,
	targetId: string,
): void {
	const oldMonitor = electronProcess.monitorClients.get(targetId);
	electronProcess.monitorClients.delete(targetId);
	if (oldMonitor) {
		void closeClient(oldMonitor);
	}
	if (electronProcess.cdpTargetId === targetId) {
		if (
			electronProcess.cdpClient &&
			electronProcess.cdpClient !== oldMonitor
		) {
			void closeClient(electronProcess.cdpClient);
		}
		electronProcess.cdpClient = undefined;
		electronProcess.cdpTargetId = undefined;
	}
}

const MUTATING_CDP_METHODS = new Set([
	"Runtime.evaluate",
	"Runtime.callFunctionOn",
	"Page.navigate",
	"Page.reload",
]);

function isMutatingCdpMethod(method: string): boolean {
	return method.startsWith("Input.") || MUTATING_CDP_METHODS.has(method);
}

export async function executeCDPCommand(
	electronProcess: ElectronProcess,
	targetId: string,
	method: string,
	params: Record<string, unknown> = {},
	timeoutMs = CDP_COMMAND_TIMEOUT_MS,
): Promise<unknown> {
	electronProcess.lastActivityAt = Date.now();
	const client = await connectToCDPTarget(electronProcess, targetId);
	try {
		return await withTimeout(
			client.send(method, params),
			timeoutMs,
			`CDP ${method}`,
		);
	} catch (err) {
		if (!isCdpTransportError(err)) {
			throw err;
		}
		const errMsg = err instanceof Error ? err.message : String(err);
		const isTimeout = /timed out|TIMEDOUT|ETIMEDOUT/i.test(errMsg);
		// Avoid double-executing side-effecting commands on timeout: drop the
		// wedged client so the next call reconnects, then rethrow.
		if (isTimeout && isMutatingCdpMethod(method)) {
			log.warn(
				`[${electronProcess.id}] Mutating CDP ${method} timed out; invalidating client without retry.`,
			);
			invalidateCdpClient(electronProcess, targetId);
			void ensureMonitoring(electronProcess).catch(() => {});
			throw err;
		}
		// One reconnect attempt for dropped sockets / non-mutating commands
		log.warn(
			`[${electronProcess.id}] CDP ${method} failed, reconnecting:`,
			err,
		);
		invalidateCdpClient(electronProcess, targetId);
		const retry = await connectToCDPTarget(electronProcess, targetId);
		try {
			const res = await withTimeout(
				retry.send(method, params),
				timeoutMs,
				`CDP ${method} (retry)`,
			);
			// Restore console/network monitoring on the reconnected target.
			void ensureMonitoring(electronProcess).catch(() => {});
			return res;
		} catch (retryErr) {
			// Timed-out / dead sockets leave chrome-remote-interface wedged —
			// drop the client so the next tool call opens a fresh session.
			if (isCdpTransportError(retryErr)) {
				invalidateCdpClient(electronProcess, targetId);
			}
			throw retryErr;
		}
	}
}

export async function withTimeout<T>(
	promise: Promise<T>,
	ms: number,
	label: string,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<T>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error(`${label} timed out after ${ms}ms`)),
					ms,
				);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/** An element box plus the viewport it was measured in. */
export interface ClipBox {
	x: number;
	y: number;
	width: number;
	height: number;
	viewportWidth: number;
	viewportHeight: number;
}

/** A capture rectangle, and whether it had to be cut down to fit. */
export interface ClampedClip {
	x: number;
	y: number;
	width: number;
	height: number;
	truncated: boolean;
}

/**
 * Intersect an element's box with the viewport.
 *
 * `getBoundingClientRect` will happily report a box outside the viewport: an
 * element scrolled above the fold has a negative `y`, and a horizontally
 * scrolling table is routinely wider than the window. `Page.captureScreenshot`
 * does not reject such a clip — it returns something else, usually the whole
 * window, which silently answers a different question than the caller asked.
 *
 * @param box The element rect and the viewport it was measured against.
 * @returns The visible portion, or null when the element is entirely outside.
 */
export function clampClipToViewport(box: ClipBox): ClampedClip | null {
	const left = Math.max(0, box.x);
	const top = Math.max(0, box.y);
	const right = Math.min(box.viewportWidth, box.x + box.width);
	const bottom = Math.min(box.viewportHeight, box.y + box.height);
	if (right <= left || bottom <= top) {
		return null;
	}
	return {
		x: left,
		y: top,
		width: right - left,
		height: bottom - top,
		// Compare the clamped edges against the original ones rather than the
		// sizes with a tolerance. `Math.max`/`Math.min` return an operand
		// UNCHANGED when they do not bite, so an untouched edge is exactly equal
		// and this needs no epsilon — and it does not quietly swallow a real
		// sub-pixel crop. `getBoundingClientRect` is fractional, so an element
		// starting at x = -0.5 is genuinely cropped, and a tolerance of a whole
		// CSS pixel would report it as complete.
		truncated:
			left > box.x ||
			top > box.y ||
			right < box.x + box.width ||
			bottom < box.y + box.height,
	};
}

export async function captureScreenshot(
	electronProcess: ElectronProcess,
	targetId?: string,
	format: "png" | "jpeg" = "png",
	quality?: number,
	selector?: string,
): Promise<{
	targetId: string;
	mimeType: string;
	data: string;
	clip?: {
		x: number;
		y: number;
		width: number;
		height: number;
		selector: string;
		/** Set when the element did not fit the viewport and was cut down. */
		truncated?: boolean;
		/** Full element size, present only when `truncated`. */
		elementWidth?: number;
		elementHeight?: number;
		/**
		 * False when capture fell back to a mode that cannot honour `clip`, so
		 * the image is the whole window rather than the element.
		 */
		applied?: boolean;
	};
}> {
	await updateCDPTargets(electronProcess);
	const target = pickPageTarget(electronProcess, targetId);
	if (!target?.id) {
		throw new Error("No page target available for screenshot");
	}

	// Always close any existing debugger session on this target before
	// reconnecting — Chromium allows only one CDP websocket per target.
	const existingMonitor = electronProcess.monitorClients.get(target.id);
	electronProcess.monitorClients.delete(target.id);
	if (existingMonitor) {
		await closeClient(existingMonitor);
	}
	if (electronProcess.cdpTargetId === target.id) {
		if (
			electronProcess.cdpClient &&
			electronProcess.cdpClient !== existingMonitor
		) {
			await closeClient(electronProcess.cdpClient);
		}
		electronProcess.cdpClient = undefined;
		electronProcess.cdpTargetId = undefined;
	}

	await ensureMonitoring(electronProcess, target.id);

	let clip:
		| { x: number; y: number; width: number; height: number; scale: number }
		| undefined;
	let clipMeta:
		| {
				x: number;
				y: number;
				width: number;
				height: number;
				selector: string;
				/** Set when the element did not fit the viewport and was cut down. */
				truncated?: boolean;
				/** Full element size, present only when `truncated`. */
				elementWidth?: number;
				elementHeight?: number;
				/**
				 * False when capture fell back to a mode that cannot honour `clip`, so
				 * the image is the whole window rather than the element.
				 */
				applied?: boolean;
		  }
		| undefined;

	if (selector) {
		const box = (await evalValue(
			electronProcess,
			target.id,
			`(() => {
				const el = document.querySelector(${JSON.stringify(selector)});
				if (!el) return null;
				const r = el.getBoundingClientRect();
				if (r.width <= 0 || r.height <= 0) return null;
				return {
					x: r.x,
					y: r.y,
					width: r.width,
					height: r.height,
					viewportWidth: window.innerWidth,
					viewportHeight: window.innerHeight,
					scale: window.devicePixelRatio || 1
				};
			})()`,
		)) as {
			x: number;
			y: number;
			width: number;
			height: number;
			viewportWidth: number;
			viewportHeight: number;
			scale: number;
		} | null;

		if (!box) {
			throw new Error(
				`No visible element matched selector for screenshot clip: ${selector}`,
			);
		}

		const visible = clampClipToViewport(box);
		if (!visible) {
			throw new Error(
				`Element matched by ${selector} is outside the viewport ` +
					`(rect ${Math.round(box.x)},${Math.round(box.y)} ` +
					`${Math.round(box.width)}x${Math.round(box.height)}; viewport ` +
					`${box.viewportWidth}x${box.viewportHeight}). ` +
					`Scroll it into view before capturing.`,
			);
		}

		clip = {
			x: visible.x,
			y: visible.y,
			width: visible.width,
			height: visible.height,
			scale: 1,
		};
		clipMeta = {
			x: visible.x,
			y: visible.y,
			width: visible.width,
			height: visible.height,
			selector,
			// Say so when the element did not fit, rather than handing back a
			// partial capture that looks complete.
			...(visible.truncated
				? {
						truncated: true,
						elementWidth: Math.round(box.width),
						elementHeight: Math.round(box.height),
					}
				: {}),
		};
	}

	const paramsBase = {
		format,
		...(format === "jpeg" && quality ? { quality } : {}),
		...(clip ? { clip } : {}),
	};

	let result: { data: string };
	// Cleared when capture falls back to a mode that cannot honour the clip.
	let clipApplied = true;
	const tryCapture = async (fromSurface: boolean) => {
		try {
			return (await withTimeout(
				executeCDPCommand(
					electronProcess,
					target.id,
					"Page.captureScreenshot",
					{
						...paramsBase,
						fromSurface,
					},
				),
				clip ? 10000 : 8000,
				`Page.captureScreenshot(fromSurface=${fromSurface})`,
			)) as { data: string };
		} catch (err: unknown) {
			const cdpErr = err as { response?: { code?: number } } | null | undefined;
			if (cdpErr?.response?.code === -32603) {
				// CDP throws internal error instead of timeout. We should treat it as timeout to retry.
				throw new Error(
					`Page.captureScreenshot(fromSurface=${fromSurface}) timed out`,
				);
			}
			throw err;
		}
	};

	const resetPageSocket = async () => {
		const mon = electronProcess.monitorClients.get(target.id);
		electronProcess.monitorClients.delete(target.id);
		if (mon) await closeClient(mon);
		if (electronProcess.cdpTargetId === target.id) {
			if (electronProcess.cdpClient && electronProcess.cdpClient !== mon) {
				await closeClient(electronProcess.cdpClient);
			}
			electronProcess.cdpClient = undefined;
			electronProcess.cdpTargetId = undefined;
		}
		await ensureMonitoring(electronProcess, target.id);
	};

	try {
		// fromSurface behavior is environment-dependent: under headless/no-GPU,
		// capture can hang on one value and succeed on the other. Try both,
		// reconnecting the page socket between attempts so we never retry an
		// identical-failing call.
		if (clip) {
			// `fromSurface: false` silently IGNORES `clip`: it returns a full-window
			// capture AND reports success, so a false-then-true fallback never
			// reaches the value that actually clips. Verified against Electron 43 /
			// Chrome 150 with a 400x200 clip:
			//
			//   fromSurface: true   -> 800x400   (clipped)
			//   fromSurface: false  -> 4184x1640 (whole window, no error)
			//
			// So `true` has to come first. `false` stays as a fallback for
			// environments without surface capture, but the result is then NOT
			// clipped and is reported as such rather than passed off as a crop.
			try {
				result = await tryCapture(true);
			} catch (err) {
				log.warn(
					`[${electronProcess.id}] clipped screenshot fromSurface=true failed, retrying without (result will not be clipped):`,
					err,
				);
				await resetPageSocket();
				result = await tryCapture(false);
				clipApplied = false;
			}
		} else {
			try {
				result = await tryCapture(true);
			} catch (err) {
				log.warn(
					`[${electronProcess.id}] screenshot fromSurface failed, retrying without:`,
					err,
				);
				await resetPageSocket();
				result = await tryCapture(false);
			}
		}
	} catch (err) {
		log.warn(
			`[${electronProcess.id}] screenshot failed, one more reconnect:`,
			err,
		);
		await resetPageSocket();
		// Final attempt: try whichever mode we haven't tried last. For a clipped
		// capture that is `false`, which cannot honour the clip.
		result = await tryCapture(!clip);
		if (clip) clipApplied = false;
	}

	if (clipMeta && !clipApplied) {
		clipMeta = { ...clipMeta, applied: false };
	}

	return {
		targetId: target.id,
		mimeType: format === "jpeg" ? "image/jpeg" : "image/png",
		data: result.data,
		...(clipMeta ? { clip: clipMeta } : {}),
	};
}

export async function saveScreenshot(
	electronProcess: ElectronProcess,
	filePath: string,
	targetId?: string,
	format: "png" | "jpeg" = "png",
	quality?: number,
	selector?: string,
): Promise<{
	targetId: string;
	path: string;
	bytes: number;
	mimeType: string;
	clip?: {
		x: number;
		y: number;
		width: number;
		height: number;
		selector: string;
		/** Set when the element did not fit the viewport and was cut down. */
		truncated?: boolean;
		/** Full element size, present only when `truncated`. */
		elementWidth?: number;
		elementHeight?: number;
		/**
		 * False when capture fell back to a mode that cannot honour `clip`, so
		 * the image is the whole window rather than the element.
		 */
		applied?: boolean;
	};
}> {
	const shot = await captureScreenshot(
		electronProcess,
		targetId,
		format,
		quality,
		selector,
	);
	const resolved = validateOutputPath(filePath);
	fs.mkdirSync(path.dirname(resolved), { recursive: true });
	const buffer = Buffer.from(shot.data, "base64");
	fs.writeFileSync(resolved, buffer);
	return {
		targetId: shot.targetId,
		path: resolved,
		bytes: buffer.length,
		mimeType: shot.mimeType,
		...(shot.clip ? { clip: shot.clip } : {}),
	};
}

export async function getOuterHtml(
	electronProcess: ElectronProcess,
	selector?: string,
	targetId?: string,
): Promise<{ targetId: string; html: string }> {
	await updateCDPTargets(electronProcess);
	const target = pickPageTarget(electronProcess, targetId);
	const expression = selector
		? `(() => { const el = document.querySelector(${JSON.stringify(
				selector,
			)}); return el ? el.outerHTML : null; })()`
		: "document.documentElement.outerHTML";

	const result = (await executeCDPCommand(
		electronProcess,
		target.id,
		"Runtime.evaluate",
		{
			expression,
			returnByValue: true,
			awaitPromise: true,
		},
	)) as { result?: { value?: string | null } };

	const html = result.result?.value;
	if (html == null) {
		throw new Error(
			selector
				? `No element matched selector: ${selector}`
				: "Could not read document HTML",
		);
	}

	return { targetId: target.id, html };
}

export async function diagnoseProcess(id?: string): Promise<unknown> {
	const procs = id
		? [getProcess(id)].filter(Boolean)
		: Array.from(electronProcesses.values());

	if (id && !procs.length) {
		throw new Error(`Process not found: ${id}`);
	}

	const reports = [];
	for (const proc of procs as ElectronProcess[]) {
		let portOk = false;
		let portError: string | undefined;
		if (proc.debugPort) {
			const probe = await probeDebugPort(proc.debugPort);
			portOk = probe.ok;
			portError = probe.error;
			if (probe.ok && probe.targets) {
				proc.targets = probe.targets;
				proc.lastTargetUpdate = new Date();
			}
		}

		const byRole = { page: 0, worker: 0, browser: 0, other: 0 };
		for (const t of proc.targets ?? []) {
			byRole[classifyTargetRole(t.type)] += 1;
		}

		const recentErrors = proc.consoleMessages
			.filter((m) => m.level === "error" || m.level === "assert")
			.slice(-5);

		reports.push({
			id: proc.id,
			name: proc.name,
			status: proc.status,
			attached: proc.attached,
			pid: proc.pid,
			debugPort: proc.debugPort,
			debugPortReachable: portOk,
			debugPortError: portError,
			appPath: proc.appPath,
			targetSummary: byRole,
			targets: (proc.targets ?? []).map((t) => ({
				id: t.id,
				type: t.type,
				role: classifyTargetRole(t.type),
				title: t.title,
				url: t.url,
				debuggable: Boolean(t.webSocketDebuggerUrl),
			})),
			logChunks: proc.logs.length,
			consoleMessages: proc.consoleMessages.length,
			networkEntries: proc.networkEntries.length,
			recentConsoleErrors: recentErrors,
			monitoringTargets: Array.from(proc.monitorClients.keys()),
			hints: [
				!portOk && proc.status === "running"
					? "Debug port is not reachable — app may have exited or remote debugging is off"
					: null,
				byRole.page === 0 && portOk
					? "No page targets yet — window may still be loading"
					: null,
				recentErrors.length
					? "Recent console/exceptions present — inspect with get_console_messages"
					: null,
			].filter(Boolean),
		});
	}

	return { processes: reports, discovered: await discoverDebugPorts() };
}

export async function getElectronDebugInfo(
	id: string,
): Promise<ElectronDebugInfo | null> {
	const electronProcess = electronProcesses.get(id);
	if (!electronProcess) {
		return null;
	}

	if (electronProcess.status === "running" && electronProcess.debugPort) {
		try {
			await updateCDPTargets(electronProcess);
		} catch (err) {
			log.warn(`[${id}] Could not update CDP targets:`, err);
		}
	}

	const targetSummary = { pages: 0, workers: 0, browser: 0, other: 0 };
	const webContents =
		electronProcess.targets?.map((target, index) => {
			const role = classifyTargetRole(target.type);
			targetSummary[
				role === "page"
					? "pages"
					: role === "worker"
						? "workers"
						: role === "browser"
							? "browser"
							: "other"
			] += 1;
			return {
				id: index + 1,
				url: target.url,
				title: target.title,
				type: target.type,
				role,
				debuggable: Boolean(target.webSocketDebuggerUrl),
				debugPort: electronProcess.debugPort,
				targetId: target.id,
			};
		}) ?? [];

	return {
		id: electronProcess.id,
		name: electronProcess.name,
		status: electronProcess.status,
		attached: electronProcess.attached,
		pid: electronProcess.pid,
		debugPort: electronProcess.debugPort,
		startTime: electronProcess.startTime,
		appPath: electronProcess.appPath,
		targetSummary,
		webContents,
		recentConsoleErrors: electronProcess.consoleMessages
			.filter((m) => m.level === "error" || m.source === "exception")
			.slice(-10),
	};
}

export function pickPageTarget(
	electronProcess: ElectronProcess,
	targetId?: string,
	preferredRole: "page" | "worker" | "browser" | "any" = "page",
): CDPTarget {
	if (!electronProcess.targets?.length) {
		throw new Error(
			`No CDP targets available for process ${electronProcess.id}`,
		);
	}

	if (targetId) {
		const match = electronProcess.targets.find((t) => t.id === targetId);
		if (!match) {
			throw new Error(`Target ${targetId} not found`);
		}
		return match;
	}

	if (preferredRole !== "any") {
		// An explicit targetId is honoured above, so preferring the application
		// here only changes which target is chosen when the caller did not say.
		const roleMatch = preferAppTarget(
			electronProcess.targets.filter(
				(t) => classifyTargetRole(t.type) === preferredRole,
			),
		);
		if (roleMatch) return roleMatch;
	}

	return (
		electronProcess.targets.find((t) => t.type === "page") ??
		electronProcess.targets.find((t) => Boolean(t.webSocketDebuggerUrl)) ??
		electronProcess.targets[0]
	);
}

export function pickTargetByRole(
	electronProcess: ElectronProcess,
	role: "page" | "worker" | "browser" | "other",
	targetId?: string,
): CDPTarget {
	if (targetId) {
		return pickPageTarget(electronProcess, targetId, "any");
	}
	const match = preferAppTarget(
		(electronProcess.targets ?? []).filter(
			(t) => classifyTargetRole(t.type) === role,
		),
	);
	if (!match) {
		throw new Error(
			`No ${role} target found for process ${electronProcess.id}`,
		);
	}
	return match;
}

export function clearProcessBuffers(
	electronProcess: ElectronProcess,
	what: Array<"console" | "network" | "logs" | "ipc" | "audits"> = [
		"console",
		"network",
		"logs",
	],
): { cleared: string[] } {
	const cleared: string[] = [];
	if (what.includes("console")) {
		electronProcess.consoleMessages = [];
		cleared.push("console");
	}
	if (what.includes("network")) {
		electronProcess.networkEntries = [];
		cleared.push("network");
	}
	if (what.includes("logs")) {
		electronProcess.logs = [];
		cleared.push("logs");
	}
	if (what.includes("ipc")) {
		electronProcess.ipcEntries = [];
		cleared.push("ipc");
	}
	if (what.includes("audits")) {
		electronProcess.auditIssues = [];
		cleared.push("audits");
	}
	return { cleared };
}

async function evalValue(
	electronProcess: ElectronProcess,
	targetId: string,
	expression: string,
): Promise<unknown> {
	const result = (await executeCDPCommand(
		electronProcess,
		targetId,
		"Runtime.evaluate",
		{
			expression,
			returnByValue: true,
			awaitPromise: true,
		},
	)) as {
		result?: { value?: unknown; subtype?: string; description?: string };
	};
	if (result.result?.subtype === "error") {
		throw new Error(result.result.description || "evaluate error");
	}
	return result.result?.value;
}

export async function getPageInfo(
	electronProcess: ElectronProcess,
	targetId?: string,
): Promise<{
	targetId: string;
	url: string;
	title: string;
	readyState: string;
	userAgent: string;
}> {
	await updateCDPTargets(electronProcess);
	const target = pickPageTarget(electronProcess, targetId);
	const info = (await evalValue(
		electronProcess,
		target.id,
		`({
			url: location.href,
			title: document.title,
			readyState: document.readyState,
			userAgent: navigator.userAgent
		})`,
	)) as {
		url: string;
		title: string;
		readyState: string;
		userAgent: string;
	};
	return { targetId: target.id, ...info };
}

export function isTransientNavigationError(err: unknown): boolean {
	const msg = err instanceof Error ? err.message : String(err);
	return /Execution context was destroyed|Cannot find context with specified id|Inspected target navigated or closed|Target closed/i.test(
		msg,
	);
}

export async function navigatePage(
	electronProcess: ElectronProcess,
	url: string,
	targetId?: string,
	waitUntilLoad = true,
	timeoutMs = 15000,
): Promise<{ targetId: string; url: string; title: string }> {
	await updateCDPTargets(electronProcess);
	const target = pickPageTarget(electronProcess, targetId);
	await executeCDPCommand(electronProcess, target.id, "Page.enable", {});
	await executeCDPCommand(electronProcess, target.id, "Page.navigate", { url });

	if (waitUntilLoad) {
		const started = Date.now();
		let loaded = false;
		// Brief settle so navigation begins before polling document.readyState.
		await new Promise((r) => setTimeout(r, 50));
		while (Date.now() - started < timeoutMs) {
			try {
				const ready = await evalValue(
					electronProcess,
					target.id,
					"document.readyState",
				);
				if (ready === "complete") {
					loaded = true;
					break;
				}
			} catch (err) {
				if (!isTransientNavigationError(err)) {
					throw err;
				}
			}
			await new Promise((r) => setTimeout(r, 150));
		}
		if (!loaded) {
			throw new Error(
				`navigate to ${url} timed out after ${timeoutMs}ms waiting for page load`,
			);
		}
	}

	const info = await getPageInfo(electronProcess, target.id);
	return { targetId: target.id, url: info.url, title: info.title };
}

export async function elementCenter(
	electronProcess: ElectronProcess,
	targetId: string,
	selector: string,
): Promise<{ x: number; y: number }> {
	const box = (await evalValue(
		electronProcess,
		targetId,
		`(() => {
			const el = document.querySelector(${JSON.stringify(selector)});
			if (!el) return null;
			if (typeof el.scrollIntoView === "function") {
				el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
			}
			const r = el.getBoundingClientRect();
			if (r.width <= 0 || r.height <= 0) return null;
			return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
		})()`,
	)) as { x: number; y: number } | null;

	if (!box) {
		throw new Error(`No visible element for selector: ${selector}`);
	}
	return box;
}

export async function clickSelector(
	electronProcess: ElectronProcess,
	selector: string,
	targetId?: string,
	button: "left" | "right" | "middle" = "left",
): Promise<{ targetId: string; selector: string; x: number; y: number }> {
	await updateCDPTargets(electronProcess);
	const target = pickPageTarget(electronProcess, targetId);
	const { x, y } = await elementCenter(electronProcess, target.id, selector);
	const btn =
		button === "right" ? "right" : button === "middle" ? "middle" : "left";

	await executeCDPCommand(
		electronProcess,
		target.id,
		"Input.dispatchMouseEvent",
		{
			type: "mousePressed",
			x,
			y,
			button: btn,
			clickCount: 1,
		},
	);
	await executeCDPCommand(
		electronProcess,
		target.id,
		"Input.dispatchMouseEvent",
		{
			type: "mouseReleased",
			x,
			y,
			button: btn,
			clickCount: 1,
		},
	);

	return { targetId: target.id, selector, x, y };
}

export async function hoverSelector(
	electronProcess: ElectronProcess,
	selector: string,
	targetId?: string,
): Promise<{ targetId: string; selector: string; x: number; y: number }> {
	await updateCDPTargets(electronProcess);
	const target = pickPageTarget(electronProcess, targetId);
	const { x, y } = await elementCenter(electronProcess, target.id, selector);
	// A move from elsewhere is what fires mouseover. A single move onto the
	// point can be ignored if the pointer was already considered to be there.
	await executeCDPCommand(
		electronProcess,
		target.id,
		"Input.dispatchMouseEvent",
		{ type: "mouseMoved", x: 0, y: 0, button: "none" },
	);
	await executeCDPCommand(
		electronProcess,
		target.id,
		"Input.dispatchMouseEvent",
		{ type: "mouseMoved", x, y, button: "none" },
	);
	return { targetId: target.id, selector, x, y };
}

export async function scrollTarget(
	electronProcess: ElectronProcess,
	options: {
		selector?: string;
		deltaX?: number;
		deltaY?: number;
		targetId?: string;
	} = {},
): Promise<{
	targetId: string;
	selector?: string;
	deltaX: number;
	deltaY: number;
	x: number;
	y: number;
}> {
	await updateCDPTargets(electronProcess);
	const target = pickPageTarget(electronProcess, options.targetId);
	const deltaX = options.deltaX ?? 0;
	const deltaY = options.deltaY ?? (options.selector ? 0 : 400);
	if (options.selector && deltaX === 0 && deltaY === 0) {
		await evalValue(
			electronProcess,
			target.id,
			`(() => {
				const el = document.querySelector(${JSON.stringify(options.selector)});
				if (!el) return false;
				el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
				return true;
			})()`,
		);
		const center = await elementCenter(electronProcess, target.id, options.selector);
		return {
			targetId: target.id,
			selector: options.selector,
			deltaX: 0,
			deltaY: 0,
			x: center.x,
			y: center.y,
		};
	}
	let x = 200;
	let y = 200;
	let scrolledViaDom = false;
	if (options.selector) {
		const center = await elementCenter(electronProcess, target.id, options.selector);
		x = center.x;
		y = center.y;
		scrolledViaDom = Boolean(
			await evalValue(
				electronProcess,
				target.id,
				`(() => {
					const el = document.querySelector(${JSON.stringify(options.selector)});
					if (!el || typeof el.scrollBy !== "function") return false;
					const beforeTop = el.scrollTop;
					const beforeLeft = el.scrollLeft;
					el.scrollBy({ left: ${deltaX}, top: ${deltaY}, behavior: "instant" });
					return el.scrollTop !== beforeTop || el.scrollLeft !== beforeLeft;
				})()`,
			),
		);
	}
	if (!scrolledViaDom) {
		await executeCDPCommand(
			electronProcess,
			target.id,
			"Input.dispatchMouseEvent",
			{
				type: "mouseWheel",
				x,
				y,
				deltaX,
				deltaY,
			},
		);
	}
	return {
		targetId: target.id,
		selector: options.selector,
		deltaX,
		deltaY,
		x,
		y,
	};
}

export async function dragSelector(
	electronProcess: ElectronProcess,
	fromSelector: string,
	toSelector: string,
	targetId?: string,
	data?: string,
): Promise<{
	targetId: string;
	fromSelector: string;
	toSelector: string;
	from: { x: number; y: number };
	to: { x: number; y: number };
	data: string;
	html5: boolean;
}> {
	await updateCDPTargets(electronProcess);
	const target = pickPageTarget(electronProcess, targetId);
	const from = await elementCenter(electronProcess, target.id, fromSelector);
	const to = await elementCenter(electronProcess, target.id, toSelector);
	const steps = 8;
	await executeCDPCommand(
		electronProcess,
		target.id,
		"Input.dispatchMouseEvent",
		{
			type: "mousePressed",
			x: from.x,
			y: from.y,
			button: "left",
			clickCount: 1,
		},
	);
	for (let i = 1; i <= steps; i++) {
		const x = from.x + ((to.x - from.x) * i) / steps;
		const y = from.y + ((to.y - from.y) * i) / steps;
		await executeCDPCommand(
			electronProcess,
			target.id,
			"Input.dispatchMouseEvent",
			{ type: "mouseMoved", x, y, button: "left" },
		);
	}
	await executeCDPCommand(
		electronProcess,
		target.id,
		"Input.dispatchMouseEvent",
		{
			type: "mouseReleased",
			x: to.x,
			y: to.y,
			button: "left",
			clickCount: 1,
		},
	);
	const payload =
		data ??
		String(
			(await evalValue(
				electronProcess,
				target.id,
				`document.querySelector(${JSON.stringify(fromSelector)})?.textContent || ""`,
			)) ?? "",
		);
	const dragData = {
		items: [{ mimeType: "text/plain", data: payload }],
		dragOperationsMask: 1,
	};
	let html5 = false;
	let cdpDragSucceeded = false;
	try {
		for (const type of ["dragEnter", "dragOver", "drop"] as const) {
			await executeCDPCommand(
				electronProcess,
				target.id,
				"Input.dispatchDragEvent",
				{ type, x: to.x, y: to.y, data: dragData },
			);
		}
		cdpDragSucceeded = true;
		html5 = true;
	} catch {
		/* Older targets have no Input.dispatchDragEvent. Fall back to synthetic DOM DragEvents below. */
	}
	if (!cdpDragSucceeded) {
		html5 = Boolean(
			await evalValue(
				electronProcess,
				target.id,
				`(() => {
					const from = document.querySelector(${JSON.stringify(fromSelector)});
					const to = document.querySelector(${JSON.stringify(toSelector)});
					if (!from || !to || typeof DataTransfer === "undefined" || typeof DragEvent === "undefined") return false;
					const dt = new DataTransfer();
					dt.setData("text/plain", ${JSON.stringify(payload)});
					dt.effectAllowed = "copy";
					const fire = (el, type) => el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
					fire(from, "dragstart");
					fire(to, "dragenter");
					fire(to, "dragover");
					fire(to, "drop");
					fire(from, "dragend");
					return true;
				})()`,
			),
		);
	}
	return {
		targetId: target.id,
		fromSelector,
		toSelector,
		from,
		to,
		data: payload,
		html5,
	};
}

export async function typeText(
	electronProcess: ElectronProcess,
	text: string,
	options: {
		selector?: string;
		targetId?: string;
		clear?: boolean;
		pressEnter?: boolean;
	} = {},
): Promise<{ targetId: string; typed: string }> {
	await updateCDPTargets(electronProcess);
	const target = pickPageTarget(electronProcess, options.targetId);

	if (options.selector) {
		await clickSelector(electronProcess, options.selector, target.id);
		if (options.clear) {
			await evalValue(
				electronProcess,
				target.id,
				`(() => {
					const el = document.querySelector(${JSON.stringify(options.selector)});
					if (!el) return false;
					if ('value' in el) el.value = '';
					el.textContent = '';
					el.dispatchEvent(new Event('input', { bubbles: true }));
					return true;
				})()`,
			);
		}
	}

	await executeCDPCommand(electronProcess, target.id, "Input.insertText", {
		text,
	});

	if (options.pressEnter) {
		await executeCDPCommand(
			electronProcess,
			target.id,
			"Input.dispatchKeyEvent",
			{
				type: "keyDown",
				key: "Enter",
				code: "Enter",
				windowsVirtualKeyCode: 13,
			},
		);
		await executeCDPCommand(
			electronProcess,
			target.id,
			"Input.dispatchKeyEvent",
			{
				type: "keyUp",
				key: "Enter",
				code: "Enter",
				windowsVirtualKeyCode: 13,
			},
		);
	}

	return { targetId: target.id, typed: text };
}

export async function waitForCondition(
	electronProcess: ElectronProcess,
	options: {
		selector?: string;
		text?: string;
		urlIncludes?: string;
		consoleIncludes?: string;
		/** Wait until selector matches no elements (or is not visible). */
		hidden?: string;
		/** Wait until selector is present and not disabled. */
		enabled?: string;
		/** Wait until selector matches at least this many nodes. */
		count?: { selector: string; min: number };
		timeoutMs?: number;
		targetId?: string;
		screenshotOnTimeout?: boolean;
	},
): Promise<{
	targetId: string;
	matched: string;
	elapsedMs: number;
	timeoutScreenshotPath?: string;
}> {
	const timeoutMs = options.timeoutMs ?? 10000;
	await updateCDPTargets(electronProcess);
	const target = pickPageTarget(electronProcess, options.targetId);
	const started = Date.now();

	const hasCondition = Boolean(
		options.selector ||
			options.text ||
			options.urlIncludes ||
			options.consoleIncludes ||
			options.hidden ||
			options.enabled ||
			options.count,
	);
	if (!hasCondition) {
		throw new Error(
			"Provide at least one wait condition (selector, text, urlIncludes, consoleIncludes, hidden, enabled, count)",
		);
	}

	while (Date.now() - started < timeoutMs) {
		const matches: string[] = [];
		try {
			if (options.selector) {
			const found = await evalValue(
				electronProcess,
				target.id,
				`!!document.querySelector(${JSON.stringify(options.selector)})`,
			);
			if (found) matches.push(`selector:${options.selector}`);
		}

		if (options.hidden) {
			const gone = await evalValue(
				electronProcess,
				target.id,
				`(() => {
					const el = document.querySelector(${JSON.stringify(options.hidden)});
					if (!el) return true;
					const style = window.getComputedStyle(el);
					const isHidden =
						style.display === "none" ||
						style.visibility === "hidden" ||
						parseFloat(style.opacity) === 0 ||
						el.getClientRects().length === 0;
					return isHidden;
				})()`,
			);
			if (gone) matches.push(`hidden:${options.hidden}`);
		}

		if (options.enabled) {
			const ok = await evalValue(
				electronProcess,
				target.id,
				`(() => {
					const el = document.querySelector(${JSON.stringify(options.enabled)});
					if (!el) return false;
					const isDisabled =
						el.hasAttribute("disabled") ||
						el.getAttribute("aria-disabled") === "true" ||
						(el instanceof HTMLButtonElement && el.disabled) ||
						(el instanceof HTMLInputElement && el.disabled);
					return !isDisabled;
				})()`,
			);
			if (ok) matches.push(`enabled:${options.enabled}`);
		}

		if (options.count) {
			const n = Number(
				(await evalValue(
					electronProcess,
					target.id,
					`document.querySelectorAll(${JSON.stringify(
						options.count.selector,
					)}).length`,
				)) ?? 0,
			);
			if (n >= options.count.min) {
				matches.push(
					`count:${options.count.selector}>=${options.count.min} (got ${n})`,
				);
			}
		}

		if (options.text) {
			const found = await evalValue(
				electronProcess,
				target.id,
				`document.body && document.body.innerText.includes(${JSON.stringify(
					options.text,
				)})`,
			);
			if (found) matches.push(`text:${options.text}`);
		}

		if (options.urlIncludes) {
			const url = String(
				(await evalValue(electronProcess, target.id, "location.href")) ?? "",
			);
			if (url.includes(options.urlIncludes)) {
				matches.push(`url:${options.urlIncludes}`);
			}
		}

		if (options.consoleIncludes) {
			const needle = options.consoleIncludes;
			const hit = electronProcess.consoleMessages.some((m) =>
				m.text.includes(needle),
			);
			if (hit) matches.push(`console:${needle}`);
		}

		let expectedCount = 0;
		if (options.selector) expectedCount++;
		if (options.hidden) expectedCount++;
		if (options.enabled) expectedCount++;
		if (options.count) expectedCount++;
		if (options.text) expectedCount++;
		if (options.urlIncludes) expectedCount++;
		if (options.consoleIncludes) expectedCount++;

			if (matches.length === expectedCount) {
				return {
					targetId: target.id,
					matched: matches.join(", "),
					elapsedMs: Date.now() - started,
				};
			}
		} catch (err) {
			// Retry through transient navigation/context-destroyed errors until timeoutMs.
			if (!isTransientNavigationError(err)) {
				throw err;
			}
		}

		await new Promise((r) => setTimeout(r, 150));
	}

	let timeoutScreenshotPath: string | undefined;
	if (options.screenshotOnTimeout) {
		try {
			const file = path.join(
				os.tmpdir(),
				`electron-mcp-timeout-${electronProcess.id}-${Date.now()}.png`,
			);
			const saved = await saveScreenshot(
				electronProcess,
				file,
				target.id,
				"png",
			);
			timeoutScreenshotPath = saved.path;
		} catch (err) {
			log.warn("screenshotOnTimeout failed:", err);
		}
	}

	throw new Error(
		`wait_for timed out after ${timeoutMs}ms (selector=${options.selector ?? "-"}, hidden=${options.hidden ?? "-"}, enabled=${options.enabled ?? "-"}, count=${options.count ? `${options.count.selector}>=${options.count.min}` : "-"}, text=${options.text ?? "-"}, urlIncludes=${options.urlIncludes ?? "-"}, consoleIncludes=${options.consoleIncludes ?? "-"}${
			timeoutScreenshotPath ? `, screenshot=${timeoutScreenshotPath}` : ""
		})`,
	);
}

const KEY_MAP: Record<
	string,
	{ key: string; code: string; text?: string; windowsVirtualKeyCode?: number }
> = {
	Enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
	Escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
	Tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 },
	Backspace: { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 },
	Delete: { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 },
	ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 },
	ArrowRight: {
		key: "ArrowRight",
		code: "ArrowRight",
		windowsVirtualKeyCode: 39,
	},
	ArrowUp: { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 },
	ArrowDown: { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 },
	Home: { key: "Home", code: "Home", windowsVirtualKeyCode: 36 },
	End: { key: "End", code: "End", windowsVirtualKeyCode: 35 },
	Space: { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " },
};

export async function pressKey(
	electronProcess: ElectronProcess,
	key: string,
	options: {
		targetId?: string;
		selector?: string;
		modifiers?: Array<"Alt" | "Control" | "Meta" | "Shift">;
		repeat?: number;
	} = {},
): Promise<{
	targetId: string;
	key: string;
	modifiers: string[];
	repeat: number;
}> {
	await updateCDPTargets(electronProcess);
	const target = pickPageTarget(electronProcess, options.targetId);
	if (options.selector) {
		await clickSelector(electronProcess, options.selector, target.id);
	}

	const modifiers = options.modifiers ?? [];
	const repeat = Math.max(1, options.repeat ?? 1);
	const mapped = KEY_MAP[key] ?? {
		key,
		code:
			key.length === 1
				? /^[0-9]$/.test(key)
					? `Digit${key}`
					: /^[a-zA-Z]$/.test(key)
						? `Key${key.toUpperCase()}`
						: key
				: key,
		text: key.length === 1 ? key : undefined,
	};

	let modifierBits = 0;
	if (modifiers.includes("Alt")) modifierBits |= 1;
	if (modifiers.includes("Control")) modifierBits |= 2;
	if (modifiers.includes("Meta")) modifierBits |= 4;
	if (modifiers.includes("Shift")) modifierBits |= 8;

	const sendCharEvent = Boolean(mapped.text && modifiers.length === 0);
	for (let i = 0; i < repeat; i++) {
		await executeCDPCommand(
			electronProcess,
			target.id,
			"Input.dispatchKeyEvent",
			{
				type: sendCharEvent ? "rawKeyDown" : "keyDown",
				modifiers: modifierBits,
				key: mapped.key,
				code: mapped.code,
				windowsVirtualKeyCode: mapped.windowsVirtualKeyCode,
				...(sendCharEvent ? {} : { text: mapped.text }),
			},
		);
		if (sendCharEvent) {
			await executeCDPCommand(
				electronProcess,
				target.id,
				"Input.dispatchKeyEvent",
				{
					type: "char",
					modifiers: modifierBits,
					key: mapped.key,
					code: mapped.code,
					text: mapped.text,
				},
			);
		}
		await executeCDPCommand(
			electronProcess,
			target.id,
			"Input.dispatchKeyEvent",
			{
				type: "keyUp",
				modifiers: modifierBits,
				key: mapped.key,
				code: mapped.code,
				windowsVirtualKeyCode: mapped.windowsVirtualKeyCode,
			},
		);
	}

	return { targetId: target.id, key, modifiers, repeat };
}

/** Live MCP logging for console events (all levels when enabled). */
let consoleLiveLogging = false;

export function setConsoleLiveLogging(enabled: boolean): boolean {
	consoleLiveLogging = enabled;
	return consoleLiveLogging;
}

export function isConsoleLiveLoggingEnabled(): boolean {
	return consoleLiveLogging;
}

export function pickMainTarget(
	electronProcess: ElectronProcess,
	targetId?: string,
): CDPTarget {
	if (!electronProcess.targets?.length) {
		throw new Error(
			`No CDP targets available for process ${electronProcess.id}`
		);
	}
	if (targetId) {
		return pickPageTarget(electronProcess, targetId, "any");
	}

	const targets = electronProcess.targets;
	const nodeLike =
		targets.find((t) => t.type === "node") ??
		(electronProcess.inspectPort ? targets.find((t) => t.port === electronProcess.inspectPort || (Boolean(t.webSocketDebuggerUrl && t.webSocketDebuggerUrl.includes(String(electronProcess.inspectPort))))) : undefined) ??
		targets.find((t) => t.type === "service_worker" && RE_LIKELY_MAIN.test(`${t.title} ${t.url}`)) ??
		targets.find((t) => /node/i.test(t.type));

	if (!nodeLike) {
		throw new Error(
			`No main/node target found for ${electronProcess.id}. Start with inspectMain:true (adds --inspect) or pass targetId from list_targets.`
		);
	}
	return nodeLike;
}

export async function evaluateMain(
	electronProcess: ElectronProcess,
	expression: string,
	targetId?: string,
	returnByValue = true,
): Promise<{ targetId: string; targetType: string; result: unknown }> {
	let target: CDPTarget | undefined;
	let lastErr: unknown;
	for (let attempt = 0; attempt < 5; attempt++) {
		try {
			await updateCDPTargets(electronProcess, attempt > 0);
			target = pickMainTarget(electronProcess, targetId);
			break;
		} catch (err) {
			lastErr = err;
			if (attempt === 4 || !electronProcess.inspectPort) break;
			await new Promise((r) => setTimeout(r, 200));
		}
	}
	if (!target) {
		if (lastErr) throw lastErr;
		target = pickMainTarget(electronProcess, targetId);
	}
	const result = await executeCDPCommand(
		electronProcess,
		target.id,
		"Runtime.evaluate",
		{
			expression,
			returnByValue,
			awaitPromise: true,
		},
	);
	return {
		targetId: target.id,
		targetType: target.type,
		result,
	};
}

export function listTargetsByRole(electronProcess: ElectronProcess): Array<{
	id: string;
	type: string;
	role: ReturnType<typeof classifyTargetRole>;
	title: string;
	url: string;
	likelyMain: boolean;
}> {
	return (electronProcess.targets ?? []).map((t) => {
		const role = classifyTargetRole(t.type);
		const likelyMain =
			t.type === "node" ||
			t.type === "browser" ||
			RE_LIKELY_MAIN.test(`${t.type} ${t.title} ${t.url}`);
		return {
			id: t.id,
			type: t.type,
			role,
			title: t.title,
			url: t.url,
			likelyMain,
		};
	});
}

export async function getCookies(
	electronProcess: ElectronProcess,
	options: { urls?: string[]; targetId?: string } = {},
): Promise<{ targetId: string; cookies: unknown[] }> {
	await updateCDPTargets(electronProcess);
	const target = pickPageTarget(electronProcess, options.targetId);
	await executeCDPCommand(electronProcess, target.id, "Network.enable", {});
	const result = (await executeCDPCommand(
		electronProcess,
		target.id,
		"Network.getCookies",
		options.urls?.length ? { urls: options.urls } : {},
	)) as { cookies?: unknown[] };
	return { targetId: target.id, cookies: result.cookies ?? [] };
}

export async function setCookie(
	electronProcess: ElectronProcess,
	cookie: {
		name: string;
		value: string;
		url?: string;
		domain?: string;
		path?: string;
		secure?: boolean;
		httpOnly?: boolean;
		sameSite?: "Strict" | "Lax" | "None";
		expires?: number;
	},
	targetId?: string,
): Promise<{ targetId: string; success: boolean }> {
	await updateCDPTargets(electronProcess);
	const target = pickPageTarget(electronProcess, targetId);
	await executeCDPCommand(electronProcess, target.id, "Network.enable", {});
	if (!cookie.url && !cookie.domain) {
		const href = String(
			(await evalValue(electronProcess, target.id, "location.href")) ?? "",
		);
		if (!href || href === "about:blank") {
			throw new Error("Provide cookie.url or cookie.domain (page has no URL)");
		}
		cookie = { ...cookie, url: href };
	}
	const result = (await executeCDPCommand(
		electronProcess,
		target.id,
		"Network.setCookie",
		cookie,
	)) as { success?: boolean };
	return { targetId: target.id, success: Boolean(result.success) };
}

export async function deleteCookie(
	electronProcess: ElectronProcess,
	cookie: { name: string; url?: string; domain?: string; path?: string },
	targetId?: string,
): Promise<{ targetId: string; name: string }> {
	await updateCDPTargets(electronProcess);
	const target = pickPageTarget(electronProcess, targetId);
	await executeCDPCommand(electronProcess, target.id, "Network.enable", {});
	let params = cookie;
	if (!params.url && !params.domain) {
		const href = String(
			(await evalValue(electronProcess, target.id, "location.href")) ?? "",
		);
		if (!href || href === "about:blank") {
			throw new Error("Provide cookie.url or cookie.domain (page has no URL)");
		}
		params = { ...params, url: href };
	}
	await executeCDPCommand(
		electronProcess,
		target.id,
		"Network.deleteCookies",
		params,
	);
	return { targetId: target.id, name: cookie.name };
}

export async function getStorage(
	electronProcess: ElectronProcess,
	kind: "localStorage" | "sessionStorage" = "localStorage",
	targetId?: string,
): Promise<{
	targetId: string;
	kind: string;
	entries: Record<string, string>;
}> {
	await updateCDPTargets(electronProcess);
	const target = pickPageTarget(electronProcess, targetId);
	const entries = (await evalValue(
		electronProcess,
		target.id,
		`(() => {
			const store = window[${JSON.stringify(kind)}];
			if (!store) return {};
			const out = {};
			for (let i = 0; i < store.length; i++) {
				const key = store.key(i);
				if (key != null) out[key] = store.getItem(key);
			}
			return out;
		})()`,
	)) as Record<string, string>;
	return { targetId: target.id, kind, entries: entries ?? {} };
}

export async function setStorage(
	electronProcess: ElectronProcess,
	kind: "localStorage" | "sessionStorage",
	entries: Record<string, string>,
	options: { clear?: boolean; targetId?: string } = {},
): Promise<{ targetId: string; kind: string; keys: string[] }> {
	await updateCDPTargets(electronProcess);
	const target = pickPageTarget(electronProcess, options.targetId);
	const keys = Object.keys(entries);
	await evalValue(
		electronProcess,
		target.id,
		`(() => {
			const store = window[${JSON.stringify(kind)}];
			if (!store) throw new Error(${JSON.stringify(kind)} + ' unavailable');
			if (${options.clear ? "true" : "false"}) store.clear();
			const entries = ${JSON.stringify(entries)};
			for (const [k, v] of Object.entries(entries)) store.setItem(k, String(v));
			return true;
		})()`,
	);
	return { targetId: target.id, kind, keys };
}

type TraceSession = {
	targetId: string;
	events: unknown[];
	startedAt: number;
	categories: string;
};

const traceSessions = new Map<string, TraceSession>();

/** Drop any in-progress CDP tracing session for a process (best-effort). */
function abandonTracingSession(processId: string): void {
	const session = traceSessions.get(processId) as
		| (TraceSession & {
				_onData?: (p: unknown) => void;
				_client?: CDP.Client;
		  })
		| undefined;
	if (!session) return;
	try {
		if (session._client && session._onData) {
			session._client.removeListener(
				"Tracing.dataCollected",
				session._onData,
			);
		}
		void session._client?.send?.("Tracing.end").catch(() => {
			// ignore — process may already be gone
		});
	} catch {
		// ignore
	}
	traceSessions.delete(processId);
}

const processCleanupHooks: Array<(processId: string) => void> = [];

/**
 * Register a best-effort cleanup hook invoked when a managed session is
 * forgotten or stopped (CPU profiles, etc.). Hooks must not throw.
 */
export function registerProcessCleanup(
	hook: (processId: string) => void,
): void {
	processCleanupHooks.push(hook);
}

function runProcessCleanup(processId: string): void {
	abandonTracingSession(processId);
	for (const hook of processCleanupHooks) {
		try {
			hook(processId);
		} catch (err) {
			log.warn(`[${processId}] process cleanup hook failed:`, err);
		}
	}
}

/**
 * Finalize a session that has stopped or crashed: abandon tracing, close CDP
 * sockets, and remove it from the managed map so list_apps / resources don't
 * accumulate forever.
 */
function forgetProcess(id: string): void {
	runProcessCleanup(id);
	const proc = electronProcesses.get(id);
	if (proc) {
		void closeAllClients(proc);
	}
	electronProcesses.delete(id);
}

const DEFAULT_TRACE_CATEGORIES = [
	"devtools.timeline",
	"v8.execute",
	"disabled-by-default-devtools.timeline",
	"disabled-by-default-devtools.timeline.frame",
	"disabled-by-default-devtools.timeline.stack",
	"disabled-by-default-v8.cpu_profiler",
	"disabled-by-default-v8.cpu_profiler.hires",
].join(",");

export async function startTracing(
	electronProcess: ElectronProcess,
	options: { categories?: string; targetId?: string } = {},
): Promise<{ processId: string; targetId: string; categories: string }> {
	await updateCDPTargets(electronProcess);
	const target = pickPageTarget(electronProcess, options.targetId);
	if (traceSessions.has(electronProcess.id)) {
		throw new Error(
			`Tracing already active for ${electronProcess.id}. Call stop_tracing first.`,
		);
	}

	const client = await connectToCDPTarget(electronProcess, target.id);
	const categories = options.categories?.trim() || DEFAULT_TRACE_CATEGORIES;
	const session: TraceSession = {
		targetId: target.id,
		events: [],
		startedAt: Date.now(),
		categories,
	};

	const onData = (params: unknown) => {
		const p = params as { value?: unknown[] };
		if (Array.isArray(p.value)) {
			session.events.push(...p.value);
		}
	};
	client.on("Tracing.dataCollected", onData);

	await client.send("Tracing.start", {
		categories,
		transferMode: "ReportEvents",
		options: "record-as-much-as-possible",
	});

	(
		session as TraceSession & {
			_onData?: (p: unknown) => void;
			_client?: CDP.Client;
		}
	)._onData = onData;
	(session as TraceSession & { _client?: CDP.Client })._client = client;
	traceSessions.set(electronProcess.id, session);

	return {
		processId: electronProcess.id,
		targetId: target.id,
		categories,
	};
}

export async function stopTracing(
	electronProcess: ElectronProcess,
	filePath?: string,
): Promise<{
	processId: string;
	targetId: string;
	eventCount: number;
	path: string;
	elapsedMs: number;
}> {
	const session = traceSessions.get(electronProcess.id) as
		| (TraceSession & {
				_onData?: (p: unknown) => void;
				_client?: CDP.Client;
		  })
		| undefined;
	if (!session) {
		throw new Error(`No active tracing session for ${electronProcess.id}`);
	}

	const client =
		session._client ??
		(await connectToCDPTarget(electronProcess, session.targetId));

	const complete = new Promise<void>((resolve) => {
		let timer: ReturnType<typeof setTimeout>;
		const onComplete = () => {
			clearTimeout(timer);
			client.removeListener("Tracing.tracingComplete", onComplete);
			resolve();
		};
		client.on("Tracing.tracingComplete", onComplete);
		timer = setTimeout(() => {
			client.removeListener("Tracing.tracingComplete", onComplete);
			resolve();
		}, 5000);
	});

	await client.send("Tracing.end");
	await complete;

	if (session._onData) {
		client.removeListener("Tracing.dataCollected", session._onData);
	}

	const resolved = filePath
		? validateOutputPath(filePath)
		: path.resolve(
				os.tmpdir(),
				`electron-mcp-trace-${electronProcess.id}-${Date.now()}.json`,
			);
	fs.mkdirSync(path.dirname(resolved), { recursive: true });
	fs.writeFileSync(
		resolved,
		JSON.stringify(
			{
				metadata: {
					processId: electronProcess.id,
					targetId: session.targetId,
					categories: session.categories,
					startedAt: session.startedAt,
					stoppedAt: Date.now(),
				},
				traceEvents: session.events,
			},
			null,
			2,
		),
	);

	traceSessions.delete(electronProcess.id);

	return {
		processId: electronProcess.id,
		targetId: session.targetId,
		eventCount: session.events.length,
		path: resolved,
		elapsedMs: Date.now() - session.startedAt,
	};
}

export function parseDebugPortFromCommand(command: string): number | undefined {
	const m = command.match(RE_DEBUG_PORT);
	if (!m) return undefined;
	const port = Number(m[1] || m[2]);
	return Number.isFinite(port) && port >= 1 && port <= 65535 ? port : undefined;
}

export function parseInspectPortFromCommand(command: string): number | undefined {
	const m = command.match(RE_INSPECT_PORT);
	if (!m) return undefined;
	const port = Number(m[1]);
	return Number.isFinite(port) && port >= 1 && port <= 65535 ? port : undefined;
}

async function listOsProcesses(): Promise<
	Array<{ pid: number; command: string }>
> {
	if (process.platform === "win32") {
		try {
			let rows: Array<{ ProcessId?: number; CommandLine?: string }> = [];
			try {
				const { stdout } = await execFileAsync(
					"powershell.exe",
					[
						"-NoProfile",
						"-Command",
						"Get-CimInstance Win32_Process -Filter \"Name LIKE '%electron%' OR CommandLine LIKE '%electron%'\" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress",
					],
					{ maxBuffer: 20 * 1024 * 1024 }
				);
				const parsed = JSON.parse(stdout || "[]") as
					| Array<{ ProcessId?: number; CommandLine?: string }>
					| { ProcessId?: number; CommandLine?: string };
				rows = Array.isArray(parsed) ? parsed : [parsed];
			} catch {
				// Filter query failed or produced invalid JSON; fall through to full query
			}

			if (!rows.length || !rows[0]?.ProcessId) {
				const { stdout: fullStdout } = await execFileAsync(
					"powershell.exe",
					[
						"-NoProfile",
						"-Command",
						"Get-CimInstance Win32_Process | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress",
					],
					{ maxBuffer: 20 * 1024 * 1024 }
				);
				const fullParsed = JSON.parse(fullStdout || "[]") as
					| Array<{ ProcessId?: number; CommandLine?: string }>
					| { ProcessId?: number; CommandLine?: string };
				rows = Array.isArray(fullParsed) ? fullParsed : [fullParsed];
			}

			return rows
				.filter((r) => r.ProcessId && r.CommandLine)
				.map((r) => ({
					pid: Number(r.ProcessId),
					command: String(r.CommandLine),
				}));
		} catch (err) {
			log.warn("Windows process listing failed:", err);
			return [];
		}
	}

	// Linux / macOS: prefer `ps`
	try {
		const { stdout } = await execFileAsync(
			"ps",
			process.platform === "darwin"
				? ["-ax", "-o", "pid=,command="]
				: ["-eo", "pid=,args="],
			{ maxBuffer: 20 * 1024 * 1024 }
		);
		return stdout
			.split("\n")
			.map((line) => line.trim())
			.filter(Boolean)
			.map((line) => {
				const m = line.match(/^(\d+)\s+(.*)$/);
				if (!m) return null;
				return { pid: Number(m[1]), command: m[2] };
			})
			.filter((x): x is { pid: number; command: string } => Boolean(x));
	} catch (err) {
		log.warn("ps process listing failed:", err);
		return [];
	}
}

export type FoundElectronApp = {
	pid: number;
	command: string;
	debugPort?: number;
	inspectPort?: number;
	likelyElectron: boolean;
};

export async function findRunningElectronApps(): Promise<FoundElectronApp[]> {
	const procs = await listOsProcesses();
	const found: FoundElectronApp[] = [];
	for (const p of procs) {
		const cmd = p.command;
		if (!RE_ELECTRON_CMD.test(cmd)) continue;
		const isHelper = RE_HELPER_PROC.test(cmd);
		const debugPort = parseDebugPortFromCommand(cmd);
		const inspectPort = parseInspectPortFromCommand(cmd);

		// Prefer main processes; still include helpers that expose a debug port.
		if (isHelper && !debugPort) continue;

		found.push({
			pid: p.pid,
			command: cmd.length > 400 ? `${cmd.slice(0, 400)}…` : cmd,
			debugPort,
			inspectPort,
			likelyElectron: true,
		});
	}

	const byPid = new Map<number, FoundElectronApp>();
	for (const f of found) byPid.set(f.pid, f);
	return Array.from(byPid.values()).sort((a, b) => a.pid - b.pid);
}

export async function resolveDebugPortForPid(
	pid: number,
): Promise<{ pid: number; debugPort: number; command?: string }> {
	const apps = await findRunningElectronApps();
	const match = apps.find((a) => a.pid === pid);
	if (match?.debugPort) {
		return { pid, debugPort: match.debugPort, command: match.command };
	}

	// Fallback: read cmdline directly for this pid
	if (process.platform !== "win32") {
		try {
			const cmdline = fs
				.readFileSync(`/proc/${pid}/cmdline`, "utf8")
				.replace(/\0/g, " ")
				.trim();
			const debugPort = parseDebugPortFromCommand(cmdline);
			if (debugPort) {
				return { pid, debugPort, command: cmdline };
			}
		} catch {
			// ignore
		}
	}

	// Last resort: scan common ports and match version Browser target title/user-agent? Can't match PID easily.
	// Scan listening sockets owned by pid on Linux.
	if (process.platform === "linux") {
		try {
			const { stdout } = await execFileAsync("bash", [
				"-lc",
				`ss -ltnp 2>/dev/null | grep -E 'pid=${pid},' || true`,
			]);
			const ports = Array.from(stdout.matchAll(/:(\d+)\s/g), (m) =>
				Number(m[1]),
			).filter((p) => p >= 1024);
			for (const port of [...new Set(ports)]) {
				const probe = await probeDebugPort(port);
				if (probe.ok) {
					return { pid, debugPort: port };
				}
			}
		} catch {
			// ignore
		}
	}

	throw new Error(
		`Could not resolve a Chrome DevTools port for pid ${pid}. ` +
			`Start the app with --remote-debugging-port=PORT, or use discover_apps / find_apps.`,
	);
}

export async function attachByPid(
	pid: number,
	name?: string,
): Promise<ElectronProcess> {
	const resolved = await resolveDebugPortForPid(pid);
	const proc = await attachToDebugPort(
		resolved.debugPort,
		name ?? `pid:${pid}`,
	);
	return proc;
}
