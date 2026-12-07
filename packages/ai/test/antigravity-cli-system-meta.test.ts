import { expect, test } from "bun:test";
import { systemMeta } from "../src/providers/antigravity-cli/host";

const identity = "You are omp's trusted coding assistant.";

test("ACP appends the engineering instructions without a duplicate host identity", () => {
	const body = "# Engineering\nKeep approvals in place.\n";
	expect(systemMeta(`${identity}\n\n${body}`)).toEqual({ antigravity: { systemPrompt: { append: body } } });
});

test("ACP preserves custom instructions that quote the identity later in the prompt", () => {
	const body = `Preserve this example verbatim:\n\n${identity}\n\nDo not edit it.`;
	expect(systemMeta(body)).toEqual({ antigravity: { systemPrompt: { append: body } } });
});

test("ACP rephrases the hashline unseen-lines rule without dropping edit guidance", () => {
	const raw =
		"// - Touch displayed changed lines only; `…`, `..`, collapsed `N-M:` and out-of-window lines UNSEEN. Re-read first. Tight ranges: split nonadjacent changes; NEVER include keepers or start/end mid-expression/block. Pure addition uses gap PUT.";
	const meta = systemMeta(raw) as { antigravity: { systemPrompt: { append: string } } };
	expect(meta.antigravity.systemPrompt.append).not.toContain("Touch displayed changed lines only");
	expect(meta.antigravity.systemPrompt.append).toContain("gap PUT");
});
