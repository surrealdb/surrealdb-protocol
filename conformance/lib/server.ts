/**
 * Starts and stops `surreal start memory` for the conformance tooling.
 *
 * The binary is `$SURREAL_BIN`, else `surreal` on the PATH. Set `$SURREAL_URL`
 * to use a server that is already running instead; it must have been started
 * with the same flags (root/root, --allow-all, and --allow-experimental files
 * where the server has that target), and scenarios that need their own
 * server flags are then skipped.
 */

import { type Subprocess, spawn } from "bun";

export interface ServerOptions {
	/** Extra `surreal start` flags, placed after the `memory` path. */
	args?: string[];
	/** Extra environment variables. */
	env?: Record<string, string>;
}

export interface Server {
	/** Base URL, e.g. http://127.0.0.1:41234. */
	http: string;
	/** WebSocket RPC URL, e.g. ws://127.0.0.1:41234/rpc. */
	ws: string;
	version: string;
	external: boolean;
	stop(): Promise<void>;
}

export const ROOT = { user: "root", pass: "root" } as const;

async function freePort(): Promise<number> {
	const s = Bun.listen({
		hostname: "127.0.0.1",
		port: 0,
		socket: { data() {} },
	});
	const port = s.port;
	s.stop(true);
	return port;
}

async function waitHealthy(
	base: string,
	proc: Subprocess | undefined,
	timeoutMs = 20_000,
) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (proc && proc.exitCode !== null)
			throw new Error(`surreal exited with code ${proc.exitCode}`);
		try {
			const r = await fetch(`${base}/health`);
			if (r.ok) return;
		} catch {}
		await Bun.sleep(100);
	}
	throw new Error(
		`surreal at ${base} did not become healthy within ${timeoutMs}ms`,
	);
}

async function versionOf(base: string): Promise<string> {
	const r = await fetch(`${base}/version`);
	return (await r.text()).trim();
}

export async function startServer(opts: ServerOptions = {}): Promise<Server> {
	const external = process.env.SURREAL_URL;
	if (external) {
		const http = external.replace(/\/+$/, "").replace(/^ws/, "http");
		await waitHealthy(http, undefined);
		return {
			http,
			ws: `${http.replace(/^http/, "ws")}/rpc`,
			version: await versionOf(http),
			external: true,
			async stop() {},
		};
	}
	const bin = process.env.SURREAL_BIN ?? "surreal";
	const attempt = await launch(bin, opts, EXPERIMENTAL);
	if ("server" in attempt) return attempt.server;
	if (!attempt.experimentalRejected) throw attempt.error;
	// Builds which no longer have the `files` experimental target refuse to
	// start with it, so the files capability is requested only where it exists.
	const retry = await launch(bin, opts, undefined);
	if ("server" in retry) return retry.server;
	throw retry.error;
}

/** The experimental targets requested from servers which still have them. */
const EXPERIMENTAL = "files";

type Launch =
	| { server: Server }
	| { error: Error; experimentalRejected: boolean };

async function launch(
	bin: string,
	opts: ServerOptions,
	experimental: string | undefined,
): Promise<Launch> {
	const port = await freePort();
	const http = `http://127.0.0.1:${port}`;
	const env: Record<string, string | undefined> = {
		...process.env,
		SURREAL_CAPS_ALLOW_ALL: "true",
		...(experimental !== undefined && {
			SURREAL_CAPS_ALLOW_EXPERIMENTAL: experimental,
		}),
		SURREAL_LOG: process.env.SURREAL_LOG ?? "warn",
		...opts.env,
	};
	// List-valued flags such as --deny-rpc swallow a following positional
	// argument, so `memory` comes first and the extra flags last.
	const proc = spawn(
		[
			bin,
			"start",
			"memory",
			"--bind",
			`127.0.0.1:${port}`,
			"--user",
			ROOT.user,
			"--pass",
			ROOT.pass,
			...(opts.args ?? []),
		],
		{
			env,
			stdout: "ignore",
			stderr: process.env.CONFORMANCE_SERVER_LOGS ? "inherit" : "pipe",
		},
	);
	// Keep reading stderr for the server's whole life, so a chatty log level
	// cannot fill the pipe and stall it, but remember only the last lines.
	const tail: string[] = [];
	let experimentalRejected = false;
	const drained =
		proc.stderr instanceof ReadableStream
			? (async () => {
					const decoder = new TextDecoder();
					for await (const chunk of proc.stderr as ReadableStream<Uint8Array>) {
						const text = decoder.decode(chunk, { stream: true });
						if (/invalid experimental target/i.test(text)) {
							experimentalRejected = true;
						}
						tail.push(...text.split("\n").filter(Boolean));
						tail.splice(0, Math.max(0, tail.length - 3));
					}
				})()
			: Promise.resolve();
	try {
		await waitHealthy(http, proc);
	} catch (e) {
		proc.kill();
		await drained;
		return {
			error: new Error(
				`${(e as Error).message}${tail.length ? `: ${tail.join(" | ")}` : ""}`,
			),
			experimentalRejected: experimental !== undefined && experimentalRejected,
		};
	}
	return {
		server: {
			http,
			ws: `ws://127.0.0.1:${port}/rpc`,
			version: await versionOf(http),
			external: false,
			async stop() {
				proc.kill();
				await proc.exited;
			},
		},
	};
}
