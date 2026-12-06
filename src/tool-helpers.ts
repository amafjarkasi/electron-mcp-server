import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z, type ZodRawShape } from "zod";
import { getProcess, getAllProcesses, type ElectronProcess } from "./process-manager.js";

export function textResult(data: unknown, isError = false) {
	return {
		content: [
			{
				type: "text" as const,
				text: typeof data === "string" ? data : JSON.stringify(data, null, 2),
			},
		],
		isError,
	};
}

/**
 * Resolves a process by ID, or automatically selects the single running process
 * when processId is omitted. Throws if not found or if multiple processes run.
 */
export function resolveProcess(processId?: string): ElectronProcess {
	if (processId) {
		const proc = getProcess(processId);
		if (!proc) {
			throw new Error(`Process not found: ${processId}`);
		}
		return proc;
	}
	const running = Array.from(getAllProcesses().values()).filter(
		(p) => p.status === "running",
	);
	if (running.length === 1) {
		return running[0];
	}
	if (running.length === 0) {
		throw new Error(
			"No running Electron process found. Start an app with start_app or attach first.",
		);
	}
	throw new Error(
		`Multiple running processes found (${running.map((p) => p.id).join(", ")}). Please specify processId.`,
	);
}

/**
 * Ensures the target process exists and is currently in 'running' status.
 */
export function requireRunningProcess(processId?: string): ElectronProcess {
	const proc = resolveProcess(processId);
	if (proc.status !== "running") {
		throw new Error(`Process ${proc.id} is ${proc.status}`);
	}
	return proc;
}

/**
 * Reusable wrapper that resolves the target process, executes the handler,
 * and formats the response as standard MCP textResult with error protection.
 */
export function withProcess<T extends { processId?: string }>(
	handler: (proc: ElectronProcess, args: T) => Promise<unknown> | unknown,
) {
	return async (args: T) => {
		try {
			const proc = requireRunningProcess(args.processId);
			const res = await handler(proc, args);
			return textResult(res);
		} catch (err) {
			return textResult(err instanceof Error ? err.message : String(err), true);
		}
	};
}

export interface ToolAnnotations {
	readOnlyHint?: boolean;
	destructiveHint?: boolean;
	idempotentHint?: boolean;
	openWorldHint?: boolean;
}

export interface RegisterToolOptions<Args extends ZodRawShape = ZodRawShape> {
	description: string;
	params?: Args;
	annotations?: ToolAnnotations;
}

export interface RegisteredToolRecord {
	name: string;
	description: string;
	inputSchema?: z.ZodObject<ZodRawShape>;
	annotations?: ToolAnnotations;
	callback: (args: any, extra?: any) => Promise<any> | any;
}

const serverToolRegistries = new WeakMap<McpServer, Map<string, RegisteredToolRecord>>();

function getRegistryForServer(server: McpServer): Map<string, RegisteredToolRecord> {
	let map = serverToolRegistries.get(server);
	if (!map) {
		map = new Map();
		serverToolRegistries.set(server, map);
	}
	return map;
}

export function getRegisteredTool(
	server: McpServer | null | undefined,
	name: string,
): RegisteredToolRecord | undefined {
	if (!server) return undefined;
	const fromMap = serverToolRegistries.get(server)?.get(name);
	if (fromMap) return fromMap;
	// Fallback for unit-test mock servers that provide `_registeredTools`.
	const mockTool = (server as any)._registeredTools?.[name];
	if (mockTool && typeof mockTool.callback === "function") {
		return {
			name,
			description: mockTool.description ?? "",
			inputSchema: mockTool.inputSchema,
			annotations: mockTool.annotations,
			callback: mockTool.callback,
		};
	}
	return undefined;
}

export function listRegisteredTools(server: McpServer): RegisteredToolRecord[] {
	const map = serverToolRegistries.get(server);
	if (map && map.size > 0) {
		return Array.from(map.values());
	}
	const fallback = (server as any)._registeredTools ?? {};
	return Object.entries(fallback).map(([name, tool]: [string, any]) => ({
		name,
		description: tool.description ?? "",
		inputSchema: tool.inputSchema,
		annotations: tool.annotations,
		callback: tool.callback,
	}));
}

/**
 * Registers an MCP tool on the server with annotations metadata attached,
 * and records it in the explicit per-server registry.
 */
export function registerTool<Args extends ZodRawShape>(
	server: McpServer,
	name: string,
	options: RegisterToolOptions<Args>,
	cb: (args: z.objectOutputType<Args, z.ZodTypeAny>) => Promise<any> | any,
): void {
	if (options.params) {
		server.tool(name, options.description, options.params, cb as any);
	} else {
		server.tool(name, options.description, cb as any);
	}

	const inputSchema = options.params ? z.object(options.params) : undefined;
	getRegistryForServer(server).set(name, {
		name,
		description: options.description,
		inputSchema,
		annotations: options.annotations,
		callback: cb as any,
	});

	// Keep annotations mirrored on SDK internal entry if present (harmless no-op if SDK changes).
	const registered = (server as any)._registeredTools?.[name];
	if (registered && options.annotations) {
		registered.annotations = options.annotations;
	}
}
