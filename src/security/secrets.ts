/**
 * Resolves `{{secret:ENV_VAR_NAME}}` placeholders from `process.env`.
 * Invokes `onSecret` for each resolved value so callers can register it for
 * automatic redaction, and returns both the resolved string and a masked copy.
 */
export function resolveSecretPlaceholders(
	text: string,
	onSecret?: (secretValue: string) => void,
): { resolved: string; masked: string } {
	if (!text || typeof text !== "string" || !text.includes("{{secret:")) {
		return { resolved: text, masked: text };
	}
	let hasSecrets = false;
	const resolved = text.replace(/\{\{secret:([A-Za-z0-9_]+)\}\}/g, (_, key) => {
		const val = process.env[key];
		if (val === undefined) {
			throw new Error(`Secret environment variable "${key}" is not defined in process.env`);
		}
		hasSecrets = true;
		if (val.length > 0 && onSecret) {
			onSecret(val);
		}
		return val;
	});
	const masked = hasSecrets
		? text.replace(/\{\{secret:([A-Za-z0-9_]+)\}\}/g, "[REDACTED]")
		: text;
	return { resolved, masked };
}

/** Replace all registered secret values in `text` (longest-first to prevent partial leaks). */
export function redactSecretsString(text: string, secrets?: Set<string>): string {
	if (!secrets || secrets.size === 0 || !text || typeof text !== "string") {
		return text;
	}
	const sorted = Array.from(secrets)
		.filter((s) => Boolean(s))
		.sort((a, b) => b.length - a.length);
	let out = text;
	for (const secret of sorted) {
		out = out.split(secret).join("[REDACTED]");
	}
	return out;
}

/** Recursively redact secrets across strings, arrays, and plain objects (cycle-safe, preserves Dates). */
export function redactSecretsDeep<T>(
	value: T,
	secrets?: Set<string>,
	seen = new WeakSet<object>(),
): T {
	if (!secrets || secrets.size === 0 || value == null) return value;
	if (typeof value === "string") {
		return redactSecretsString(value, secrets) as unknown as T;
	}
	if (value instanceof Date) {
		return new Date(value.getTime()) as unknown as T;
	}
	if (Array.isArray(value)) {
		if (seen.has(value)) return "[Circular]" as unknown as T;
		seen.add(value);
		return value.map((item) => redactSecretsDeep(item, secrets, seen)) as unknown as T;
	}
	if (typeof value === "object") {
		if (seen.has(value as object)) return "[Circular]" as unknown as T;
		seen.add(value as object);
		const res: any = {};
		for (const [k, v] of Object.entries(value)) {
			res[k] = redactSecretsDeep(v, secrets, seen);
		}
		return res;
	}
	return value;
}
