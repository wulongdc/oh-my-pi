import { expect, test } from "bun:test";
import { agyCredentialEnv } from "../src/providers/antigravity-cli/credentials";

test("requests file token storage for current and legacy agy subprocesses", () => {
	expect(agyCredentialEnv()).toMatchObject({
		AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
		SSH_TTY: "omp-agy-file-auth",
	});
});
