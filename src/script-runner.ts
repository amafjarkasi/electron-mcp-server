import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { registerArtifact } from "./artifacts.js";
import { getRegisteredTool, resolveProcess } from "./tool-helpers.js";
import {
	type ElectronProcess,
	redactSecretsDeep,
	saveScreenshot,
	validateOutputPath,
	withTimeout,
} from "./process-manager.js";

export interface StepExpectation {
	status?: "success" | "error";
	contains?: string;
	equals?: { path: string; value: unknown };
	js?: string;
}

export interface StepRetryConfig {
	maxAttempts: number;
	delayMs?: number;
	backoff?: number;
}

export interface ScriptStep {
	name?: string;
	tool: string;
	args?: Record<string, unknown>;
	assign?: string;
	if?: string;
	expect?: StepExpectation;
	retry?: StepRetryConfig;
	timeoutMs?: number;
	delayBeforeMs?: number;
	delayAfterMs?: number;
	onError?: "abort" | "continue";
}

export interface StepExecutionResult {
	index: number;
	name?: string;
	tool: string;
	args: Record<string, unknown>;
	status: "passed" | "failed" | "skipped";
	durationMs: number;
	result?: unknown;
	error?: string;
	failureScreenshotUri?: string;
	diagnostics?: {
		consoleErrors?: unknown[];
		networkFailures?: unknown[];
	};
}

export interface ScriptExecutionReport {
	success: boolean;
	totalSteps: number;
	passedSteps: number;
	failedSteps: number;
	skippedSteps: number;
	durationMs: number;
	vars: Record<string, unknown>;
	timeline: StepExecutionResult[];
	exportedCode?: string;
	exportedPath?: string;
}

export function getByPath(obj: unknown, pathStr: string): unknown {
	if (obj == null) return undefined;
	const parts = pathStr.replace(/\[(\w+)\]/g, ".$1").split(".").filter(Boolean);
	let current: any = obj;
	for (const part of parts) {
		if (current == null || part === "__proto__" || part === "constructor" || part === "prototype") return undefined;
		current = current[part];
	}
	return current;
}

function resolveStepRef(steps: StepExecutionResult[], expr: string): unknown {
	if (expr.startsWith("steps[")) {
		const bracketMatch = expr.match(/^steps\[([^\]]+)\]\.?(.*)$/);
		if (bracketMatch) {
			const key = bracketMatch[1].replace(/^['"]|['"]$/g, "");
			const rest = bracketMatch[2];
			const stepObj = /^\d+$/.test(key)
				? steps[Number(key)]
				: steps.find((s) => s.name === key);
			return rest ? getByPath(stepObj, rest) : stepObj;
		}
		return getByPath(steps, expr.slice(5));
	}
	if (expr.startsWith("steps.")) {
		const restAll = expr.slice(6);
		const dotIdx = restAll.indexOf(".");
		const stepName = dotIdx === -1 ? restAll : restAll.slice(0, dotIdx);
		const rest = dotIdx === -1 ? "" : restAll.slice(dotIdx + 1);
		const stepObj = /^\d+$/.test(stepName)
			? steps[Number(stepName)]
			: steps.find((s) => s.name === stepName);
		return rest ? getByPath(stepObj, rest) : stepObj;
	}
	return undefined;
}

export function interpolateVariables(
	val: unknown,
	ctx: {
		vars: Record<string, unknown>;
		steps: StepExecutionResult[];
		env: Record<string, string | undefined>;
	},
	onSecret?: (secret: string) => void,
): unknown {
	if (typeof val === "string") {
		const exact = val.match(/^\{\{([^{}]+)\}\}$/);
		if (exact) {
			const expr = exact[1].trim();
			if (expr.startsWith("secret:")) {
				const s = ctx.env[expr.slice(7)];
				if (s !== undefined && onSecret) onSecret(s);
				return s;
			}
			if (expr.startsWith("vars.")) return getByPath(ctx.vars, expr.slice(5));
			if (expr.startsWith("steps[") || expr.startsWith("steps.")) return resolveStepRef(ctx.steps, expr);
			if (expr.startsWith("env.")) return ctx.env[expr.slice(4)];
		}
		return val.replace(/\{\{([^{}]+)\}\}/g, (_, exprRaw) => {
			const expr = exprRaw.trim();
			if (expr.startsWith("secret:")) {
				const s = ctx.env[expr.slice(7)] || "";
				if (s && onSecret) onSecret(s);
				return s;
			}
			if (expr.startsWith("vars.")) return String(getByPath(ctx.vars, expr.slice(5)) ?? "");
			if (expr.startsWith("steps[") || expr.startsWith("steps.")) return String(resolveStepRef(ctx.steps, expr) ?? "");
			if (expr.startsWith("env.")) return ctx.env[expr.slice(4)] ?? "";
			return "";
		});
	}
	if (Array.isArray(val)) {
		return val.map((item) => interpolateVariables(item, ctx, onSecret));
	}
	if (val && typeof val === "object") {
		const res: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(val)) {
			res[k] = interpolateVariables(v, ctx, onSecret);
		}
		return res;
	}
	return val;
}

const BLOCKED_PROP_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SAFE_STRING_METHODS = new Set([
	"includes",
	"startsWith",
	"endsWith",
	"trim",
	"toLowerCase",
	"toUpperCase",
]);
const SAFE_ARRAY_METHODS = new Set(["includes"]);

type ExprToken =
	| { type: "number"; value: number }
	| { type: "string"; value: string }
	| { type: "ident"; value: string }
	| { type: "op"; value: string }
	| { type: "punct"; value: string };

function tokenizeExpression(src: string): ExprToken[] {
	const tokens: ExprToken[] = [];
	let i = 0;
	while (i < src.length) {
		const ch = src[i];
		if (/\s/.test(ch)) {
			i++;
			continue;
		}
		// Strings
		if (ch === "'" || ch === '"') {
			const quote = ch;
			i++;
			let str = "";
			while (i < src.length && src[i] !== quote) {
				if (src[i] === "\\" && i + 1 < src.length) {
					const next = src[i + 1];
					if (next === "n") str += "\n";
					else if (next === "r") str += "\r";
					else if (next === "t") str += "\t";
					else str += next;
					i += 2;
				} else {
					str += src[i++];
				}
			}
			if (i >= src.length) throw new Error("Unterminated string literal");
			i++; // closing quote
			tokens.push({ type: "string", value: str });
			continue;
		}
		// Numbers
		if (/[0-9]/.test(ch)) {
			let num = "";
			while (i < src.length && /[0-9.]/.test(src[i])) num += src[i++];
			const parsed = Number(num);
			if (Number.isNaN(parsed)) throw new Error(`Invalid number: ${num}`);
			tokens.push({ type: "number", value: parsed });
			continue;
		}
		// Identifiers
		if (/[A-Za-z_$]/.test(ch)) {
			let id = "";
			while (i < src.length && /[A-Za-z0-9_$]/.test(src[i])) id += src[i++];
			tokens.push({ type: "ident", value: id });
			continue;
		}
		// Multi-char operators
		const three = src.slice(i, i + 3);
		if (three === "===" || three === "!==") {
			tokens.push({ type: "op", value: three });
			i += 3;
			continue;
		}
		const two = src.slice(i, i + 2);
		if (
			two === "==" ||
			two === "!=" ||
			two === "<=" ||
			two === ">=" ||
			two === "&&" ||
			two === "||"
		) {
			tokens.push({ type: "op", value: two });
			i += 2;
			continue;
		}
		// Single-char operators & punctuation
		if ("+-*/%<>!".includes(ch)) {
			tokens.push({ type: "op", value: ch });
			i++;
			continue;
		}
		if ("()[].,".includes(ch)) {
			tokens.push({ type: "punct", value: ch });
			i++;
			continue;
		}
		throw new Error(`Unexpected character "${ch}" in expression`);
	}
	return tokens;
}

/**
 * Zero-dependency, host-safe expression evaluator for run_script conditions
 * and expectations. Never uses eval() or new Function(); blocks prototype
 * access and arbitrary function invocation.
 */
export function safeEvalExpression(
	expr: string,
	scope: Record<string, unknown>,
): unknown {
	const tokens = tokenizeExpression(expr);
	let pos = 0;

	const peek = () => tokens[pos];
	const consume = () => tokens[pos++];

	const parseOr = (): unknown => {
		let left = parseAnd();
		while (peek()?.type === "op" && peek().value === "||") {
			consume();
			const right = parseAnd();
			left = left || right;
		}
		return left;
	};

	const parseAnd = (): unknown => {
		let left = parseEquality();
		while (peek()?.type === "op" && peek().value === "&&") {
			consume();
			const right = parseEquality();
			left = left && right;
		}
		return left;
	};

	const parseEquality = (): unknown => {
		let left = parseComparison();
		while (
			peek()?.type === "op" &&
			(peek().value === "===" ||
				peek().value === "!==" ||
				peek().value === "==" ||
				peek().value === "!=")
		) {
			const op = consume().value;
			const right = parseComparison();
			if (op === "===") left = left === right;
			else if (op === "!==") left = left !== right;
			// eslint-disable-next-line eqeqeq
			else if (op === "==") left = left == right;
			// eslint-disable-next-line eqeqeq
			else left = left != right;
		}
		return left;
	};

	const parseComparison = (): unknown => {
		let left = parseAdditive();
		while (
			peek()?.type === "op" &&
			(peek().value === "<" ||
				peek().value === "<=" ||
				peek().value === ">" ||
				peek().value === ">=")
		) {
			const op = consume().value;
			const right = parseAdditive();
			if (op === "<") left = (left as any) < (right as any);
			else if (op === "<=") left = (left as any) <= (right as any);
			else if (op === ">") left = (left as any) > (right as any);
			else left = (left as any) >= (right as any);
		}
		return left;
	};

	const parseAdditive = (): unknown => {
		let left = parseMultiplicative();
		while (
			peek()?.type === "op" &&
			(peek().value === "+" || peek().value === "-")
		) {
			const op = consume().value;
			const right = parseMultiplicative();
			left = op === "+" ? (left as any) + (right as any) : Number(left) - Number(right);
		}
		return left;
	};

	const parseMultiplicative = (): unknown => {
		let left = parseUnary();
		while (
			peek()?.type === "op" &&
			(peek().value === "*" || peek().value === "/" || peek().value === "%")
		) {
			const op = consume().value;
			const right = parseUnary();
			if (op === "*") left = Number(left) * Number(right);
			else if (op === "/") left = Number(left) / Number(right);
			else left = Number(left) % Number(right);
		}
		return left;
	};

	const parseUnary = (): unknown => {
		const t = peek();
		if (t?.type === "op" && (t.value === "!" || t.value === "-" || t.value === "+")) {
			consume();
			const val = parseUnary();
			if (t.value === "!") return !val;
			if (t.value === "-") return -Number(val);
			return +Number(val);
		}
		if (t?.type === "ident" && t.value === "typeof") {
			consume();
			return typeof parseUnary();
		}
		return parsePostfix();
	};

	const parsePostfix = (): unknown => {
		let val = parsePrimary();
		while (peek()) {
			const t = peek();
			if (t.type === "punct" && t.value === ".") {
				consume();
				const prop = consume();
				if (!prop || prop.type !== "ident") {
					throw new Error("Expected property name after '.'");
				}
				if (BLOCKED_PROP_KEYS.has(prop.value)) {
					val = undefined;
					continue;
				}
				// Check for safe whitelisted method call: val.method(...)
				if (peek()?.type === "punct" && peek().value === "(") {
					consume(); // '('
					const callArgs: unknown[] = [];
					if (!(peek()?.type === "punct" && peek().value === ")")) {
						callArgs.push(parseOr());
						while (peek()?.type === "punct" && peek().value === ",") {
							consume();
							callArgs.push(parseOr());
						}
					}
					const close = consume();
					if (!close || close.type !== "punct" || close.value !== ")") {
						throw new Error("Expected ')' after method arguments");
					}
					if (typeof val === "string" && SAFE_STRING_METHODS.has(prop.value)) {
						val = (val as any)[prop.value](...callArgs);
					} else if (Array.isArray(val) && SAFE_ARRAY_METHODS.has(prop.value)) {
						val = (val as any)[prop.value](...callArgs);
					} else {
						throw new Error(`Method call ".${prop.value}()" is not allowed in safe expressions`);
					}
				} else if (val == null) {
					val = undefined;
				} else if (prop.value === "length" && (typeof val === "string" || Array.isArray(val))) {
					val = val.length;
				} else if (typeof val === "object" && Object.prototype.hasOwnProperty.call(val, prop.value)) {
					val = (val as Record<string, unknown>)[prop.value];
				} else {
					val = undefined;
				}
			} else if (t.type === "punct" && t.value === "[") {
				consume();
				const key = parseOr();
				const close = consume();
				if (!close || close.type !== "punct" || close.value !== "]") {
					throw new Error("Expected ']' after index expression");
				}
				const keyStr = String(key);
				if (BLOCKED_PROP_KEYS.has(keyStr) || val == null) {
					val = undefined;
				} else if (typeof val === "object" && Object.prototype.hasOwnProperty.call(val, keyStr)) {
					val = (val as Record<string, unknown>)[keyStr];
				} else {
					val = undefined;
				}
			} else if (t.type === "punct" && t.value === "(") {
				throw new Error("Arbitrary function calls are not allowed in safe expressions");
			} else {
				break;
			}
		}
		return val;
	};

	const parsePrimary = (): unknown => {
		const t = consume();
		if (!t) throw new Error("Unexpected end of expression");
		if (t.type === "number" || t.type === "string") return t.value;
		if (t.type === "ident") {
			if (t.value === "true") return true;
			if (t.value === "false") return false;
			if (t.value === "null") return null;
			if (t.value === "undefined") return undefined;
			if (BLOCKED_PROP_KEYS.has(t.value)) return undefined;
			if (Object.prototype.hasOwnProperty.call(scope, t.value)) {
				return scope[t.value];
			}
			return undefined;
		}
		if (t.type === "punct" && t.value === "(") {
			const inner = parseOr();
			const close = consume();
			if (!close || close.type !== "punct" || close.value !== ")") {
				throw new Error("Expected closing ')'");
			}
			return inner;
		}
		throw new Error(`Unexpected token: ${JSON.stringify(t)}`);
	};

	const result = parseOr();
	if (pos < tokens.length) {
		throw new Error(`Unexpected trailing token: ${JSON.stringify(tokens[pos])}`);
	}
	return result;
}

export function evaluateCondition(
	condition: string,
	ctx: { vars: Record<string, unknown>; steps: StepExecutionResult[] },
): boolean {
	try {
		// First check simple boolean or truthy string
		let resolved = condition.trim();
		if (resolved === "true") return true;
		if (resolved === "false") return false;

		if (resolved.includes("{{")) {
			const interpolated = interpolateVariables(resolved, { ...ctx, env: process.env });
			if (typeof interpolated === "boolean") return interpolated;
			if (typeof interpolated === "string") {
				resolved = interpolated.trim();
				if (resolved === "true") return true;
				if (resolved === "false") return false;
			} else {
				return Boolean(interpolated);
			}
		}

		// Safe predicate evaluator (no eval / new Function)
		return Boolean(safeEvalExpression(resolved, { vars: ctx.vars, steps: ctx.steps }));
	} catch {
		return false;
	}
}

export function evaluateExpectation(
	expectConfig: StepExpectation,
	rawOutput: unknown,
	isError: boolean,
): { pass: boolean; error?: string } {
	if (expectConfig.status) {
		const expectedError = expectConfig.status === "error";
		if (isError !== expectedError) {
			return {
				pass: false,
				error: `Expected status "${expectConfig.status}", but step finished with ${isError ? "error" : "success"}`,
			};
		}
	}

	if (expectConfig.contains) {
		const str = typeof rawOutput === "string" ? rawOutput : JSON.stringify(rawOutput);
		if (!str.includes(expectConfig.contains)) {
			return {
				pass: false,
				error: `Output does not contain expected substring "${expectConfig.contains}"`,
			};
		}
	}

	if (expectConfig.equals) {
		const actual = getByPath(rawOutput, expectConfig.equals.path);
		if (actual !== expectConfig.equals.value) {
			return {
				pass: false,
				error: `Expected path "${expectConfig.equals.path}" to equal ${JSON.stringify(expectConfig.equals.value)}, got ${JSON.stringify(actual)}`,
			};
		}
	}

	if (expectConfig.js) {
		try {
			const passed = Boolean(safeEvalExpression(expectConfig.js, { result: rawOutput, isError }));
			if (!passed) {
				return {
					pass: false,
					error: `JavaScript expectation expression failed: ${expectConfig.js}`,
				};
			}
		} catch (err) {
			return {
				pass: false,
				error: `Error evaluating expectation JS (${expectConfig.js}): ${err instanceof Error ? err.message : String(err)}`,
			};
		}
	}

	return { pass: true };
}

export function generatePlaywrightCode(steps: ScriptStep[], appPath = "."): string {
	const codeLines: string[] = [
		`import { test, expect, _electron as electron } from "@playwright/test";`,
		``,
		`test("automated electron workflow generated by electron-debug-mcp", async () => {`,
		`  const electronApp = await electron.launch({`,
		`    args: [${JSON.stringify(appPath)}],`,
		`  });`,
		`  const page = await electronApp.firstWindow();`,
		``,
	];

	const sanitizeComment = (text: unknown): string =>
		String(text ?? "").replace(/[\r\n]+/g, " ").trim();
	const escapeRegex = (text: unknown): string =>
		String(text ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

	for (let i = 0; i < steps.length; i++) {
		const s = steps[i];
		const args = s.args || {};
		const label = s.name
			? `// [${i + 1}] ${sanitizeComment(s.name)}`
			: `// [${i + 1}] ${sanitizeComment(s.tool)}`;
		codeLines.push(`  ${label}`);

		switch (s.tool) {
			case "navigate":
				codeLines.push(`  await page.goto(${JSON.stringify(args.url || "")});`);
				break;
			case "click":
				codeLines.push(`  await page.locator(${JSON.stringify(args.selector || "")}).click();`);
				break;
			case "click_ax":
				if (args.role) {
					codeLines.push(`  await page.getByRole(${JSON.stringify(args.role)}, { name: ${JSON.stringify(args.name || "")} }).click();`);
				} else {
					codeLines.push(`  await page.getByRole("button", { name: ${JSON.stringify(args.name || "")} }).click();`);
				}
				break;
			case "type_text":
				if (args.clear) {
					codeLines.push(`  await page.locator(${JSON.stringify(args.selector || "")}).fill(${JSON.stringify(args.text || "")});`);
				} else {
					codeLines.push(`  await page.locator(${JSON.stringify(args.selector || "")}).pressSequentially(${JSON.stringify(args.text || "")});`);
				}
				if (args.pressEnter) {
					codeLines.push(`  await page.keyboard.press("Enter");`);
				}
				break;
			case "type_ax":
				codeLines.push(`  await page.getByRole(${JSON.stringify(args.role || "textbox")}, { name: ${JSON.stringify(args.name || "")} }).fill(${JSON.stringify(args.text || "")});`);
				break;
			case "press_key":
				codeLines.push(`  await page.keyboard.press(${JSON.stringify(args.key || "")});`);
				break;
			case "hover":
				codeLines.push(`  await page.locator(${JSON.stringify(args.selector || "")}).hover();`);
				break;
			case "select_option":
				codeLines.push(`  await page.locator(${JSON.stringify(args.selector || "")}).selectOption(${JSON.stringify(args.value || args.label || "")});`);
				break;
			case "wait_for":
				if (args.selector) {
					codeLines.push(`  await page.locator(${JSON.stringify(args.selector)}).waitFor({ state: "visible" });`);
				} else {
					codeLines.push(`  await page.waitForTimeout(1000);`);
				}
				break;
			case "assert_ui":
				if (args.selector) {
					codeLines.push(`  await expect(page.locator(${JSON.stringify(args.selector)})).toBeVisible();`);
				}
				if (args.textIncludes) {
					codeLines.push(`  await expect(page.locator("body")).toContainText(${JSON.stringify(args.textIncludes)});`);
				}
				if (args.titleIncludes) {
					codeLines.push(`  await expect(page).toHaveTitle(new RegExp(${JSON.stringify(escapeRegex(args.titleIncludes))}));`);
				}
				if (args.urlIncludes) {
					codeLines.push(`  await expect(page).toHaveURL(new RegExp(${JSON.stringify(escapeRegex(args.urlIncludes))}));`);
				}
				break;
			case "save_screenshot":
				codeLines.push(`  await page.screenshot({ path: ${JSON.stringify(args.path || "screenshot.png")} });`);
				break;
			case "evaluate":
				codeLines.push(`  await page.evaluate(${JSON.stringify(args.expression || "")});`);
				break;
			case "evaluate_main":
				codeLines.push(`  await electronApp.evaluate((_electron, expr) => (0, eval)(expr), ${JSON.stringify(String(args.expression || ""))});`);
				break;
			default:
				codeLines.push(`  // MCP tool ${JSON.stringify(sanitizeComment(s.tool))} without direct Playwright translation`);
				break;
		}
		codeLines.push(``);
	}

	codeLines.push(`  await electronApp.close();`);
	codeLines.push(`});`);
	return codeLines.join("\n");
}

export async function runScriptEngine(
	server: McpServer,
	options: {
		script: ScriptStep[] | string;
		variables?: Record<string, unknown>;
		processId?: string;
		stopOnFirstError?: boolean;
		captureFailureArtifacts?: boolean;
		exportAs?: "playwright" | "json";
		exportPath?: string;
	},
): Promise<ScriptExecutionReport> {
	let steps: ScriptStep[] = [];
	if (typeof options.script === "string") {
		const trimmed = options.script.trim();
		if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
			const parsed = JSON.parse(trimmed);
			steps = Array.isArray(parsed) ? parsed : (parsed.steps || []);
		} else {
			const resolvedPath = validateOutputPath(trimmed);
			if (fs.existsSync(resolvedPath)) {
				const fileContent = fs.readFileSync(resolvedPath, "utf8");
				const parsed = JSON.parse(fileContent);
				steps = Array.isArray(parsed) ? parsed : (parsed.steps || []);
			} else {
				throw new Error(`Invalid script: expected JSON array or existing file path, got "${trimmed}"`);
			}
		}
	} else if (Array.isArray(options.script)) {
		steps = options.script;
	} else {
		throw new Error("Invalid script: steps array required");
	}

	const context = {
		vars: { ...(options.variables || {}) },
		steps: [] as StepExecutionResult[],
		env: process.env,
	};

	const startTime = Date.now();
	let passedSteps = 0;
	let failedSteps = 0;
	let skippedSteps = 0;
	let scriptSuccess = true;
	const stopOnError = options.stopOnFirstError !== false;
	const captureArtifacts = options.captureFailureArtifacts !== false;

	// Resolve running process for failure screenshot capture if available
	let proc: ElectronProcess | undefined;
	try {
		proc = resolveProcess(options.processId);
	} catch { /* may be started within script */ }

	const scriptSecrets = new Set<string>();
	const getAllSecrets = (): Set<string> => {
		const combined = new Set<string>(scriptSecrets);
		if (proc?.redactedSecrets) {
			for (const s of proc.redactedSecrets) combined.add(s);
		}
		return combined;
	};

	for (let i = 0; i < steps.length; i++) {
		const step = steps[i];
		const stepStart = Date.now();

		// Check condition
		if (step.if) {
			const shouldRun = evaluateCondition(step.if, context);
			if (!shouldRun) {
				const skipResult: StepExecutionResult = {
					index: i,
					name: step.name,
					tool: step.tool,
					args: step.args || {},
					status: "skipped",
					durationMs: 0,
				};
				context.steps.push(skipResult);
				skippedSteps++;
				continue;
			}
		}

		if (step.delayBeforeMs && step.delayBeforeMs > 0) {
			await new Promise((r) => setTimeout(r, step.delayBeforeMs));
		}

		// Interpolate arguments with context
		const rawArgs = { ...(step.args || {}) };
		if (options.processId && rawArgs.processId === undefined) {
			rawArgs.processId = options.processId;
		}

		const interpolatedArgs = interpolateVariables(rawArgs, context, (secret) => {
			scriptSecrets.add(secret);
			if (proc?.redactedSecrets) proc.redactedSecrets.add(secret);
		}) as Record<string, unknown>;
		const safeArgsForReport = redactSecretsDeep(interpolatedArgs, getAllSecrets());

		const toolName = step.tool;
		const toolRecord = getRegisteredTool(server, toolName);
		if (!toolRecord || typeof toolRecord.callback !== "function") {
			const errorMsg = `Tool "${toolName}" is not registered on this MCP server`;
			const failResult: StepExecutionResult = {
				index: i,
				name: step.name,
				tool: toolName,
				args: safeArgsForReport,
				status: "failed",
				durationMs: Date.now() - stepStart,
				error: errorMsg,
			};
			context.steps.push(failResult);
			failedSteps++;
			scriptSuccess = false;
			if (stopOnError) break;
			continue;
		}

		// Validate arguments against the tool's Zod inputSchema when available
		let callArgs: Record<string, unknown> = interpolatedArgs;
		const inputSchema = toolRecord.inputSchema;
		const hasInputSchema = Boolean(
			inputSchema && typeof inputSchema.safeParseAsync === "function",
		);
		if (hasInputSchema && inputSchema) {
			const parsed = await inputSchema.safeParseAsync(interpolatedArgs);
			if (!parsed.success) {
				const errorMsg = `Invalid arguments for tool "${toolName}": ${parsed.error.message}`;
				const failResult: StepExecutionResult = {
					index: i,
					name: step.name,
					tool: toolName,
					args: safeArgsForReport,
					status: "failed",
					durationMs: Date.now() - stepStart,
					error: errorMsg,
				};
				context.steps.push(failResult);
				failedSteps++;
				scriptSuccess = false;
				if (step.onError === "continue") {
					continue;
				}
				if (stopOnError) break;
				continue;
			}
			callArgs = parsed.data as Record<string, unknown>;
		}

		// Execute with retry
		const maxAttempts = step.retry?.maxAttempts ? Math.max(1, step.retry.maxAttempts) : 1;
		const delayMs = step.retry?.delayMs ?? 500;
		const backoff = step.retry?.backoff ?? 1;

		let attempt = 0;
		let lastError: string | undefined;
		let lastParsedResult: unknown = undefined;
		let stepPassed = false;

		while (attempt < maxAttempts) {
			attempt++;
			try {
				const invokePromise = hasInputSchema || toolRecord.callback.length >= 1
					? Promise.resolve(toolRecord.callback(callArgs, {}))
					: Promise.resolve(toolRecord.callback({}));
				const callResult =
					step.timeoutMs && step.timeoutMs > 0
						? await withTimeout(invokePromise, step.timeoutMs, `run_script step "${step.name || toolName}"`)
						: await invokePromise;
				let parsedResult: unknown = callResult;
				const text = callResult?.content?.[0]?.text;
				if (typeof text === "string") {
					try {
						parsedResult = JSON.parse(text);
					} catch {
						parsedResult = text;
					}
				}
				lastParsedResult = parsedResult;

				const isErr = Boolean(callResult?.isError);
				if (step.expect) {
					const expCheck = evaluateExpectation(step.expect, parsedResult, isErr);
					if (!expCheck.pass) {
						lastError = expCheck.error || "Expectation assertion failed";
					} else {
						stepPassed = true;
						break;
					}
				} else if (isErr) {
					lastError = typeof parsedResult === "string" ? parsedResult : (callResult?.content?.[0]?.text || "Tool execution failed");
				} else {
					stepPassed = true;
					break;
				}
			} catch (err) {
				lastError = err instanceof Error ? err.message : String(err);
			}

			if (!stepPassed && attempt < maxAttempts) {
				const sleepTime = delayMs * Math.pow(backoff, attempt - 1);
				await new Promise((r) => setTimeout(r, sleepTime));
			}
		}

		const stepDuration = Date.now() - stepStart;
		let failureScreenshotUri: string | undefined;
		let failureDiag: StepExecutionResult["diagnostics"] = undefined;

		if (!stepPassed) {
			failedSteps++;
			scriptSuccess = false;

			// Gather diagnostics
			if (!proc) {
				try { proc = resolveProcess(options.processId); } catch { /* ignore */ }
			}
			if (proc && captureArtifacts) {
				try {
					const outPath = path.join(os.tmpdir(), `script-failure-step-${i}-${Date.now()}.png`);
					const snap = await saveScreenshot(proc, outPath);
					const art = registerArtifact(proc.id, "screenshot", snap.path);
					failureScreenshotUri = `electron://artifact/${art.id}`;
				} catch { /* ignore */ }

				failureDiag = {
					consoleErrors: proc.consoleMessages
						.filter((m) => m.level === "error" || m.level === "assert" || m.source === "exception")
						.slice(-5),
					networkFailures: proc.networkEntries
						.filter((e) => Boolean(e.event === "failed" || (typeof e.status === "number" && e.status >= 400) || e.errorText))
						.slice(-5),
				};
			}

			const allSecrets = getAllSecrets();
			const stepResult: StepExecutionResult = {
				index: i,
				name: step.name,
				tool: toolName,
				args: safeArgsForReport,
				status: "failed",
				durationMs: stepDuration,
				error: lastError ? redactSecretsDeep(lastError, allSecrets) : undefined,
				result: redactSecretsDeep(lastParsedResult, allSecrets),
				...(failureScreenshotUri ? { failureScreenshotUri } : {}),
				...(failureDiag ? { diagnostics: redactSecretsDeep(failureDiag, allSecrets) } : {}),
			};
			context.steps.push(stepResult);

			if (step.onError === "continue") {
				// Continue despite failure
			} else if (stopOnError) {
				break;
			}
		} else {
			passedSteps++;
			if (!proc) {
				try {
					proc = resolveProcess(options.processId);
					if (proc?.redactedSecrets) {
						for (const s of scriptSecrets) proc.redactedSecrets.add(s);
					}
				} catch { /* ignore */ }
			}
			if (step.assign) {
				context.vars[step.assign] = lastParsedResult;
			}

			const allSecrets = getAllSecrets();
			const stepResult: StepExecutionResult = {
				index: i,
				name: step.name,
				tool: toolName,
				args: safeArgsForReport,
				status: "passed",
				durationMs: stepDuration,
				result: redactSecretsDeep(lastParsedResult, allSecrets),
			};
			context.steps.push(stepResult);
		}

		if (step.delayAfterMs && step.delayAfterMs > 0) {
			await new Promise((r) => setTimeout(r, step.delayAfterMs));
		}
	}

	let exportedCode: string | undefined;
	let exportedPath: string | undefined;

	const finalSecrets = getAllSecrets();
	const safeVars = redactSecretsDeep(context.vars, finalSecrets);
	const safeTimeline = redactSecretsDeep(context.steps, finalSecrets);

	if (options.exportAs === "playwright") {
		exportedCode = generatePlaywrightCode(steps, proc?.appPath || ".");
		if (options.exportPath) {
			const validatedPath = validateOutputPath(options.exportPath);
			fs.mkdirSync(path.dirname(validatedPath), { recursive: true });
			fs.writeFileSync(validatedPath, exportedCode, "utf8");
			exportedPath = validatedPath;
		}
	} else if (options.exportAs === "json") {
		const jsonRecipe = JSON.stringify({ steps, variables: safeVars }, null, 2);
		if (options.exportPath) {
			const validatedPath = validateOutputPath(options.exportPath);
			fs.mkdirSync(path.dirname(validatedPath), { recursive: true });
			fs.writeFileSync(validatedPath, jsonRecipe, "utf8");
			exportedPath = validatedPath;
		} else {
			exportedCode = jsonRecipe;
		}
	}

	return {
		success: scriptSuccess,
		totalSteps: steps.length,
		passedSteps,
		failedSteps,
		skippedSteps,
		durationMs: Date.now() - startTime,
		vars: safeVars,
		timeline: safeTimeline,
		...(exportedCode ? { exportedCode } : {}),
		...(exportedPath ? { exportedPath } : {}),
	};
}
