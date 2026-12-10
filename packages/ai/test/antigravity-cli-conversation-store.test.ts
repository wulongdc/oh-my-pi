import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	conversationStorePath,
	forkConversation,
	readConversationCheckpoint,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/conversation-store";

const tempDirs: string[] = [];

function createGeminiDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-agy-store-"));
	tempDirs.push(dir);
	fs.mkdirSync(path.join(dir, "antigravity-cli", "conversations"), { recursive: true });
	return dir;
}

function createWalConversation(geminiDir: string, id: string): string {
	const store = conversationStorePath(geminiDir, id);
	const db = new Database(store);
	try {
		db.run("PRAGMA journal_mode = WAL");
		db.run("CREATE TABLE trajectory_meta (trajectory_id text PRIMARY KEY, cascade_id text)");
		db.run("CREATE TABLE steps (idx integer PRIMARY KEY, step_payload blob)");
		db.run("CREATE TABLE parent_references (idx integer PRIMARY KEY, data blob)");
		db.run("CREATE TABLE gen_metadata (idx integer PRIMARY KEY, data blob)");
		db.run("CREATE TABLE executor_metadata (idx integer PRIMARY KEY, data blob)");
		db.run("INSERT INTO trajectory_meta VALUES (?, ?)", [crypto.randomUUID(), id]);
		db.run("INSERT INTO steps VALUES (0, ?)", [new Uint8Array([1, 2, 3])]);
		db.run("INSERT INTO gen_metadata VALUES (0, ?)", [new Uint8Array([4, 5])]);
		db.run("INSERT INTO executor_metadata VALUES (0, ?)", [new Uint8Array([6])]);
		db.run("PRAGMA wal_checkpoint(TRUNCATE)");
	} finally {
		db.close();
	}
	return store;
}

function digestOf(label: string): string {
	return createHash("sha256").update(label).digest("hex");
}

afterEach(() => {
	while (tempDirs.length > 0) {
		fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("antigravity-cli conversation-store", () => {
	it("reads checkpoints and forks a cleanly closed WAL store with no -wal/-shm files", () => {
		const geminiDir = createGeminiDir();
		const sourceId = crypto.randomUUID();
		const store = createWalConversation(geminiDir, sourceId);
		const digest = digestOf("turn-1");

		// Simulate agy closing SQLite cleanly on session exit (WAL header remains, sidecars removed).
		fs.rmSync(`${store}-wal`, { force: true });
		fs.rmSync(`${store}-shm`, { force: true });

		const checkpoint = readConversationCheckpoint(geminiDir, sourceId, digest);
		expect(checkpoint).toEqual({ steps: 1, generations: 1, executions: 1 });

		// Simulate another clean close before omp restarts and resumes the session.
		fs.rmSync(`${store}-wal`, { force: true });
		fs.rmSync(`${store}-shm`, { force: true });

		const forkId = forkConversation(geminiDir, sourceId, checkpoint, digest);
		expect(forkId).not.toBe(sourceId);

		const forkPath = conversationStorePath(geminiDir, forkId);
		const forkDb = new Database(forkPath, { create: false });
		try {
			const meta = forkDb.query<{ cascade_id: string }, []>("SELECT cascade_id FROM trajectory_meta").all();
			expect(meta).toEqual([{ cascade_id: forkId }]);
			const steps = forkDb.query<{ idx: number }, []>("SELECT idx FROM steps ORDER BY idx").all();
			expect(steps).toEqual([{ idx: 0 }]);
		} finally {
			forkDb.close();
		}
	});

	it("includes uncheckpointed WAL frames from a live writer and truncates post-checkpoint rows on fork", () => {
		const geminiDir = createGeminiDir();
		const sourceId = crypto.randomUUID();
		const store = createWalConversation(geminiDir, sourceId);
		const digest = digestOf("turn-2");

		const writer = new Database(store, { create: false });
		try {
			writer.run("PRAGMA wal_autocheckpoint = 0");
			writer.run("INSERT INTO steps VALUES (1, ?)", [new Uint8Array([7, 8])]);
			writer.run("INSERT INTO gen_metadata VALUES (1, ?)", [new Uint8Array([9])]);
			writer.run("INSERT INTO executor_metadata VALUES (1, ?)", [new Uint8Array([10])]);

			const checkpoint = readConversationCheckpoint(geminiDir, sourceId, digest);
			expect(checkpoint).toEqual({ steps: 2, generations: 2, executions: 2 });

			// Add an unfinished subsequent turn in the WAL.
			writer.run("INSERT INTO steps VALUES (2, ?)", [new Uint8Array([11])]);

			const forkId = forkConversation(geminiDir, sourceId, checkpoint, digest);
			const forkDb = new Database(conversationStorePath(geminiDir, forkId), { create: false });
			try {
				const steps = forkDb.query<{ idx: number }, []>("SELECT idx FROM steps ORDER BY idx").all();
				expect(steps).toEqual([{ idx: 0 }, { idx: 1 }]);
			} finally {
				forkDb.close();
			}
		} finally {
			writer.close();
		}
	});

	it("rejects missing conversation stores without creating an empty database file", () => {
		const geminiDir = createGeminiDir();
		const missingId = crypto.randomUUID();
		const missingPath = conversationStorePath(geminiDir, missingId);

		expect(() => readConversationCheckpoint(geminiDir, missingId, digestOf("missing"))).toThrow();
		expect(fs.existsSync(missingPath)).toBe(false);
	});
});
