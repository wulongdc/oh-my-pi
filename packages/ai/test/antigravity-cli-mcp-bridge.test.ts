import { afterEach, describe, expect, it } from "bun:test";
import * as net from "node:net";
import { isRecord } from "@oh-my-pi/pi-utils";
import { AgyHost, type AgyConnection, type AgyTransport } from "@oh-my-pi/pi-ai/providers/antigravity-cli/host";
import { McpBridge, type McpToolDefinition } from "@oh-my-pi/pi-ai/providers/antigravity-cli/mcp-bridge";
import { StepWriter } from "@oh-my-pi/pi-ai/providers/antigravity-cli/step-writer";
import type { Context, Model, Tool } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";

const bridges: McpBridge[] = [];

afterEach(() => {
	while (bridges.length > 0) {
		bridges.pop()!.close();
	}
});

const SAMPLE_TOOLS: McpToolDefinition[] = [
	{ name: "read", description: "Read a file", inputSchema: { type: "object", properties: {} } },
];

const SAMPLE_CONTEXT_TOOLS: Tool[] = [
	{
		name: "read",
		description: "Read a file",
		parameters: { type: "object", properties: {} } as unknown as Tool["parameters"],
	},
];

const SAMPLE_MODEL = {
	id: "gemini-4-neon",
	name: "Gemini 4 Neon",
	api: "antigravity-acp",
	provider: "antigravity-cli",
	baseUrl: "https://antigravity.google",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 64_000,
} as Model<"antigravity-acp">;

function sendJsonRpc(socket: net.Socket, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
	const { promise, resolve, reject } = Promise.withResolvers<Record<string, unknown>>();
	let buffer = "";
	const onData = (chunk: Buffer) => {
		buffer += chunk.toString("utf8");
		const nl = buffer.indexOf("\n");
		if (nl < 0) return;
		socket.off("data", onData);
		socket.off("error", onError);
		resolve(JSON.parse(buffer.slice(0, nl)) as Record<string, unknown>);
	};
	const onError = (err: Error) => {
		socket.off("data", onData);
		reject(err);
	};
	socket.on("data", onData);
	socket.on("error", onError);
	socket.write(`${JSON.stringify(payload)}\n`);
	return promise;
}

function connectTcp(port: number): Promise<net.Socket> {
	const { promise, resolve, reject } = Promise.withResolvers<net.Socket>();
	const socket = net.createConnection({ host: "127.0.0.1", port }, () => resolve(socket));
	socket.once("error", reject);
	return promise;
}

describe("antigravity-cli McpBridge", () => {
	it("becomes ready once tools/list completes and allows a replacement socket without firing onDisconnect", async () => {
		let disconnects = 0;
		const disconnected = Promise.withResolvers<void>();
		const bridge = new McpBridge(
			SAMPLE_TOOLS,
			async () => ({ content: [{ type: "text", text: "ok" }] }),
			() => {
				disconnects++;
				disconnected.resolve();
			},
		);
		bridges.push(bridge);

		expect(bridge.ready).toBe(false);
		const waiting = bridge.waitUntilReady(2_000);

		const sock1 = await connectTcp(bridge.port);
		const sock1Closed = Promise.withResolvers<void>();
		sock1.once("close", () => sock1Closed.resolve());
		const list1 = await sendJsonRpc(sock1, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
		expect(isRecord(list1.result) && Array.isArray(list1.result.tools)).toBe(true);
		expect(await waiting).toBe(true);
		expect(bridge.ready).toBe(true);

		// A reconnecting client opens sock2 before sock1 closes: sock2 must take over without killing the host.
		const sock2 = await connectTcp(bridge.port);
		await sock1Closed.promise;
		const list2 = await sendJsonRpc(sock2, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
		expect(isRecord(list2.result) && Array.isArray(list2.result.tools)).toBe(true);
		expect(disconnects).toBe(0);
		expect(bridge.ready).toBe(true);

		// Closing the active socket fires onDisconnect and clears readiness.
		sock2.destroy();
		await disconnected.promise;
		expect(disconnects).toBe(1);
		expect(bridge.ready).toBe(false);
	});

	it("returns false from waitUntilReady when no client connects before timeout", async () => {
		const bridge = new McpBridge(SAMPLE_TOOLS, async () => ({ content: [{ type: "text", text: "ok" }] }));
		bridges.push(bridge);

		expect(await bridge.waitUntilReady(30)).toBe(false);
		expect(bridge.ready).toBe(false);
	});
});

describe("antigravity-cli AgyHost MCP auto-recovery", () => {
	it("automatically restarts the agy process once when ide-tools MCP bridge is not ready on a new session", async () => {
		let starts = 0;
		let prompts = 0;
		const host = new AgyHost("/tmp/omp-agy-host-test", {
			mcpReadyTimeoutMs: 50,
			startTransport: async options => {
				const attempt = ++starts;
				const sessionId = crypto.randomUUID();
				const exit = Promise.withResolvers<number>();
				const controller = new AbortController();
				const connection: AgyConnection = {
					signal: controller.signal,
					initialize: async () => ({ protocolVersion: 1 }),
					newSession: async () => ({ sessionId, configOptions: [] }),
					loadSession: async () => ({ configOptions: [] }),
					closeSession: async () => ({}),
					setSessionConfigOption: async () => ({ configOptions: [] }),
					cancel: async () => {},
					prompt: async () => {
						prompts++;
						options.onUpdate({
							sessionId,
							update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "recovered" } },
						});
						return { stopReason: "end_turn" };
					},
				};
				const transport: AgyTransport = {
					connection,
					exited: exit.promise,
					close: () => {
						controller.abort();
						exit.resolve(0);
					},
					mcpReady: () => attempt > 1,
					waitForMcpReady: async () => attempt > 1,
				};
				return transport;
			},
		});

		const stream = new AssistantMessageEventStream();
		const writer = new StepWriter(SAMPLE_MODEL, stream);
		const context: Context = {
			messages: [{ role: "user", content: "hello", timestamp: 0 }],
			tools: SAMPLE_CONTEXT_TOOLS,
		};

		await host.step(SAMPLE_MODEL, context, {}, writer);
		host.close();

		expect(starts).toBe(2);
		expect(prompts).toBe(1);
		expect(writer.output.content).toEqual([{ type: "text", text: "recovered" }]);
	});

	it("restarts an unhealthy process automatically on the next turn after MCP bridge disconnects", async () => {
		let starts = 0;
		let firstHealthy = true;
		const host = new AgyHost("/tmp/omp-agy-host-test", {
			mcpReadyTimeoutMs: 50,
			startTransport: async options => {
				const attempt = ++starts;
				const sessionId = crypto.randomUUID();
				const exit = Promise.withResolvers<number>();
				const controller = new AbortController();
				const connection: AgyConnection = {
					signal: controller.signal,
					initialize: async () => ({ protocolVersion: 1 }),
					newSession: async () => ({ sessionId, configOptions: [] }),
					loadSession: async () => ({ configOptions: [] }),
					closeSession: async () => ({}),
					setSessionConfigOption: async () => ({ configOptions: [] }),
					cancel: async () => {},
					prompt: async params => {
						options.onUpdate({
							sessionId: params.sessionId,
							update: {
								sessionUpdate: "agent_message_chunk",
								content: { type: "text", text: `turn-${attempt}` },
							},
						});
						return { stopReason: "end_turn" };
					},
				};
				return {
					connection,
					exited: exit.promise,
					close: () => {
						controller.abort();
						exit.resolve(0);
					},
					mcpReady: () => (attempt === 1 ? firstHealthy : true),
					waitForMcpReady: async () => (attempt === 1 ? firstHealthy : true),
				};
			},
		});

		const firstWriter = new StepWriter(SAMPLE_MODEL, new AssistantMessageEventStream());
		const turn1User = { role: "user" as const, content: "first", timestamp: 0 };
		await host.step(SAMPLE_MODEL, { messages: [turn1User], tools: SAMPLE_CONTEXT_TOOLS }, {}, firstWriter);
		expect(starts).toBe(1);

		// Simulate ide-tools MCP bridge dropping between turns without killing agy.
		firstHealthy = false;

		const secondWriter = new StepWriter(SAMPLE_MODEL, new AssistantMessageEventStream());
		await host.step(
			SAMPLE_MODEL,
			{
				messages: [turn1User, firstWriter.output, { role: "user", content: "second", timestamp: 1 }],
				tools: SAMPLE_CONTEXT_TOOLS,
			},
			{},
			secondWriter,
		);
		host.close();

		expect(starts).toBe(2);
		expect(secondWriter.output.content).toEqual([{ type: "text", text: "turn-2" }]);
	});
});
