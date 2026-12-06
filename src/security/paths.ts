import * as fs from "fs";
import * as os from "os";
import * as path from "path";

function stripWinExtendedPrefix(p: string): string {
	if (process.platform === "win32") {
		if (p.startsWith("\\\\?\\UNC\\") || p.startsWith("\\\\.\\UNC\\")) {
			return "\\\\" + p.slice(8);
		}
		if (p.startsWith("\\\\?\\") || p.startsWith("\\\\.\\")) {
			return p.slice(4);
		}
	}
	return p;
}

/**
 * Resolve a path canonically, following both valid and dangling symlinks up to
 * the deepest existing ancestor so a symlink escape (e.g. `outdir -> /etc`)
 * cannot bypass blocklist / allowlist checks. Also needed on macOS where
 * `/tmp` -> `/private/tmp` and `/etc` -> `/private/etc`.
 */
export function resolveOutputPath(filePath: string, depth = 0): string {
	const cleaned = stripWinExtendedPrefix(String(filePath));
	const resolved = path.resolve(cleaned);
	const missing: string[] = [];
	let current = resolved;
	while (true) {
		try {
			const st = fs.lstatSync(current);
			if (st.isSymbolicLink()) {
				if (depth < 16) {
					const linkTarget = fs.readlinkSync(current);
					const nextPath = path.resolve(
						path.dirname(current),
						linkTarget,
						...missing,
					);
					return resolveOutputPath(nextPath, depth + 1);
				}
				return resolved;
			}
			try {
				return path.join(
					stripWinExtendedPrefix(fs.realpathSync(current)),
					...missing,
				);
			} catch {
				return resolved;
			}
		} catch {
			missing.unshift(path.basename(current));
			const parent = path.dirname(current);
			if (parent === current) {
				return resolved;
			}
			current = parent;
		}
	}
}

export function getAllowedRoots(): string[] {
	const raw = process.env.ELECTRON_MCP_ALLOWED_ROOTS?.trim();
	if (!raw) return [];
	return raw
		.split(/[;|]/)
		.map((p) => p.trim())
		.filter(Boolean)
		.map((p) => resolveOutputPath(p));
}

export function assertAppPathAllowed(appPath: string): string {
	const resolved = resolveOutputPath(appPath);
	const roots = getAllowedRoots();
	if (!roots.length) {
		return resolved;
	}
	const ok = roots.some((root) => isPathInside(root, resolved));
	if (!ok) {
		throw new Error(
			`App path ${resolved} is outside ELECTRON_MCP_ALLOWED_ROOTS (${roots.join(", ")})`,
		);
	}
	return resolved;
}

/**
 * System/sensitive locations that tool output (screenshots, traces, recipes,
 * uploads) must never read/write, even when no allowlist is configured.
 */
const OUTPUT_BLOCKED_ROOTS: string[] = (() => {
	const home = os.homedir();
	const universal = [
		path.join(home, ".ssh"),
		path.join(home, ".gnupg"),
		path.join(home, ".aws"),
		path.join(home, ".kube"),
		path.join(home, ".docker"),
		path.join(home, ".config", "gcloud"),
		path.join(home, ".azure"),
	];
	const posix = [
		"/etc",
		"/proc",
		"/sys",
		"/usr",
		"/bin",
		"/sbin",
		"/boot",
		"/dev",
		"/root",
		"/var/run",
		"/var/lib",
	];
	const darwinExtra = [
		"/System",
		"/Library",
		path.join(home, "Library", "Keychains"),
	];
	const win32 = Array.from(
		new Set(
			[
				"C:\\Windows",
				"C:\\Program Files",
				"C:\\Program Files (x86)",
				"C:\\ProgramData",
				process.env.SystemRoot,
				process.env.ProgramFiles,
				process.env["ProgramFiles(x86)"],
				process.env.ProgramData,
				path.join(home, "AppData", "Roaming", "gnupg"),
				path.join(home, "AppData", "Roaming", "gcloud"),
			].filter((p): p is string => Boolean(p && p.trim())),
		),
	);
	if (process.platform === "win32") return [...universal, ...win32];
	if (process.platform === "darwin") return [...universal, ...posix, ...darwinExtra];
	return [...universal, ...posix];
})();

/**
 * True when `candidate` is exactly `root` or a path under it.
 * Uses path.relative so sibling-prefix attacks (`/tmp/out` vs `/tmp/out-evil`)
 * are rejected. Comparison is case-insensitive on Windows and macOS.
 */
export function isPathInside(root: string, candidate: string): boolean {
	const resolvedRoot = resolveOutputPath(root);
	const resolvedCandidate = resolveOutputPath(candidate);
	const caseInsensitive =
		process.platform === "win32" || process.platform === "darwin";
	const a = caseInsensitive ? resolvedRoot.toLowerCase() : resolvedRoot;
	const b = caseInsensitive ? resolvedCandidate.toLowerCase() : resolvedCandidate;
	if (a === b) return true;
	const rel = path.relative(a, b);
	return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function getOutputRoots(): string[] {
	const raw = process.env.ELECTRON_MCP_OUTPUT_ROOTS?.trim();
	if (!raw) return [];
	return raw
		.split(/[;|]/)
		.map((p) => p.trim())
		.filter(Boolean)
		.map((p) => resolveOutputPath(p));
}

/**
 * Validate a file path that a tool will read/write.
 * Returns the resolved path if safe; throws if it targets a blocked system
 * location or (when ELECTRON_MCP_OUTPUT_ROOTS is set) falls outside the
 * configured output roots.
 */
export function validateOutputPath(filePath: string): string {
	if (filePath == null || String(filePath).trim() === "") {
		throw new Error("Output path must be a non-empty string");
	}
	const resolved = resolveOutputPath(String(filePath));

	const blocked = OUTPUT_BLOCKED_ROOTS.find((root) =>
		isPathInside(root, resolved),
	);
	if (blocked) {
		throw new Error(
			`Refusing to write to sensitive location: ${resolved} (matches blocked root ${blocked})`,
		);
	}

	const roots = getOutputRoots();
	if (roots.length) {
		const ok = roots.some((root) => isPathInside(root, resolved));
		if (!ok) {
			throw new Error(
				`Output path ${resolved} is outside ELECTRON_MCP_OUTPUT_ROOTS (${roots.join(", ")})`,
			);
		}
	}

	return resolved;
}

const BLOCKED_EXTRA_ARG_PREFIXES = [
	"--gpu-launcher",
	"--renderer-cmd-prefix",
	"--utility-cmd-prefix",
	"--browser-subprocess-path",
	"--remote-debugging-address",
	"--remote-debugging-port",
	"--inspect",
	"--inspect-brk",
	"--inspect-port",
	"--require",
	"--import",
	"--eval",
];

const BLOCKED_EXTRA_ARG_EXACT = new Set(["-r", "-e"]);

/** Reject dangerous Chromium/Node flags in start_app extraArgs. */
export function validateExtraArgs(extraArgs: string[]): string[] {
	for (const raw of extraArgs) {
		const flag = String(raw).trim();
		const lower = flag.toLowerCase();
		const flagName = lower.split("=")[0];
		if (
			BLOCKED_EXTRA_ARG_EXACT.has(flagName) ||
			BLOCKED_EXTRA_ARG_PREFIXES.includes(flagName)
		) {
			throw new Error(
				`Refusing blocked Electron/Chromium flag in extraArgs: ${flag}`,
			);
		}
	}
	return extraArgs;
}
