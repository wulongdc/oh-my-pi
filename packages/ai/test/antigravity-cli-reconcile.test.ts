import { describe, expect, it } from "bun:test";
import {
	ledgerEntries,
	planTurn,
	prunedTranscriptDigest,
	transcriptDigest,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/reconcile";
import type { Message, UserMessage } from "@oh-my-pi/pi-ai/types";
import { assistantMessage, toolResultMessage } from "./helpers/uai2";

function user(text: string): UserMessage {
	return { role: "user", content: text, timestamp: 0 };
}

/** A finished agy turn: read a file, then answer. */
function turn(): Message[] {
	return [
		user("check foo"),
		assistantMessage([{ type: "toolCall", id: "agy_1", name: "read", arguments: { path: "foo" } }]),
		toolResultMessage("agy_1", "x".repeat(200)),
		assistantMessage([{ type: "text", text: "done" }], { stopReason: "stop" }),
	];
}

describe("antigravity-cli planTurn", () => {
	it("resumes the live conversation after omp prunes a tool result agy already received", () => {
		const messages = turn();
		const ledger = { entries: ledgerEntries(messages) };
		messages[2] = toolResultMessage("agy_1", "[Uneventful result elided]", { prunedAt: 1 });
		const next = user("commit and push the changes");

		expect(planTurn([...messages, next], ledger)).toEqual({ kind: "resume", toolResult: undefined, input: [next] });
	});

	it("reseeds when a tool result changes without being pruned or a pruned result belongs to another call", () => {
		const rewritten = turn();
		const ledger = { entries: ledgerEntries(rewritten) };
		rewritten[2] = toolResultMessage("agy_1", "different output");
		expect(planTurn([...rewritten, user("next")], ledger).kind).toBe("fresh");

		const foreign = turn();
		foreign[2] = toolResultMessage("agy_2", "[Uneventful result elided]", { prunedAt: 1 });
		expect(planTurn([...foreign, user("next")], ledger).kind).toBe("fresh");
	});

	it("restores from a recorded checkpoint after restart even when a prior tool result was pruned", () => {
		const messages = turn();
		const checkpoint = { steps: 10, generations: 4, executions: 1 };
		const digest = transcriptDigest(messages);
		const prunedDigest = prunedTranscriptDigest(messages);
		const last = messages[3]!;
		if (last.role !== "assistant") throw new Error("expected assistant message");
		last.providerPayload = {
			type: "antigravityCli",
			conversationId: "0624c782-122a-4a19-8e94-6475609a30be",
			digest,
			prunedDigest,
			checkpoint,
		};

		const afterPrune = [...messages];
		afterPrune[2] = toolResultMessage("agy_1", "[shaken ~1200 tokens]", { prunedAt: 1 });
		const next = user("continue after restart");

		expect(planTurn([...afterPrune, next], undefined)).toEqual({
			kind: "restore",
			conversationId: "0624c782-122a-4a19-8e94-6475609a30be",
			digest,
			checkpoint,
			replay: [next],
		});

		// Non-pruned rewrite or foreign pruned call must not restore the stale checkpoint.
		const rewritten = [...messages];
		rewritten[2] = toolResultMessage("agy_1", "different output");
		expect(planTurn([...rewritten, next], undefined).kind).toBe("fresh");

		const foreign = [...messages];
		foreign[2] = toolResultMessage("agy_2", "[shaken ~1200 tokens]", { prunedAt: 1 });
		expect(planTurn([...foreign, next], undefined).kind).toBe("fresh");
	});
});
