// api.test.ts
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  mkdtempSync,
  rmSync,
  existsSync,
  readFileSync,
  mkdirSync,
} from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

// Adjust import to your class location
import { AiderClient } from "./api";

const REPO_PREFIX = "aider-e2e-";
const AIDER_BIN = process.env.AIDER_BIN || "aider"; // path to aider binary if needed (e.g. venv/bin/aider)
const MODEL = process.env.AIDER_MODEL || "gpt-4o";
const OPENAI_KEY =
  process.env.OPENAI_API_KEY || process.env.AIDER_OPENAI_API_KEY;

function git(cwd: string, args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

let repoDir: string;

describe.skipIf(!OPENAI_KEY)("Aider E2E", () => {
  beforeAll(() => {
    repoDir = mkdtempSync(join(tmpdir(), REPO_PREFIX));
    // init repo
    git(repoDir, ["init", "-q"]);
    git(repoDir, ["config", "user.name", "Aider E2E"]);
    git(repoDir, ["config", "user.email", "e2e@example.com"]);
    // baseline files
    writeFile(join(repoDir, "a.txt"), "hola\n");
    writeFile(join(repoDir, "b.txt"), "to be deleted\n");
    mkdirSync(join(repoDir, "keep"), { recursive: true });
    writeFile(join(repoDir, "keep/untouched.txt"), "stay\n");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-q", "-m", "baseline"]);
  }, 30_000);

  afterAll(() => {
    if (repoDir && repoDir.startsWith(tmpdir())) {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("runs end-to-end: creates, updates, deletes files and autocommits", async () => {
    const aider = new AiderClient({
      model: MODEL,
      aiderPath: AIDER_BIN,
      cwd: repoDir,
      env: { AIDER_OPENAI_API_KEY: OPENAI_KEY! },
      defaultArgs: [
        "--edit-format",
        "diff", // <-- force unified diffs (robust deletes)
        "--light-mode",
      ],
    });

    // Run with autocommit so we can verify via HEAD
    const start = Date.now();
    const result = await aider.runPrompt(
      `
    Act as a precise file editor. Make ONLY these changes and nothing else:

    1) Overwrite "a.txt" with exactly:
    OK

    2) Delete the file "b.txt" entirely (remove from repository).

    3) Create the file "c/dir/c.txt" with exactly:
    NEW

    Do not rename any files. Do not modify "keep/untouched.txt".
    Respond briefly.
    `.trim(),
      {
        autoCommits: true,
        yesAlways: true,
        subtreeOnly: true,
        // onProgress: ({ chunk }) => process.stdout.write(chunk),
      },
    );
    const duration = Date.now() - start;
    console.log(`Prompt run took ${duration} ms`);
    console.log(result);

    // --- Filesystem assertions
    // a.txt updated
    const aTxt = readFileSync(join(repoDir, "a.txt"), "utf8").trim();
    expect(aTxt).toBe("OK");

    // b.txt deleted
    expect(existsSync(join(repoDir, "b.txt"))).toBe(false);

    // c/dir/c.txt created
    const cTxt = readFileSync(join(repoDir, "c/dir/c.txt"), "utf8").trim();
    expect(cTxt).toBe("NEW");

    // untouched file remains identical
    const keepTxt = readFileSync(
      join(repoDir, "keep/untouched.txt"),
      "utf8",
    ).trim();
    expect(keepTxt).toBe("stay");

    // --- Git assertions on the latest commit
    const head = git(repoDir, ["rev-parse", "HEAD"]);
    expect(head).toMatch(/^[0-9a-f]{40}$/);

    const nameStatus = git(repoDir, [
      "diff-tree",
      "--no-commit-id",
      "--name-status",
      "-r",
      head,
    ]);
    // Normalize lines like: "M\ta.txt", "D\tb.txt", "A\tc/dir/c.txt"
    const lines = nameStatus
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);

    // Expect exactly those three file changes (order may vary)
    const want = new Set(["M\ta.txt", "D\tb.txt", "A\tc/dir/c.txt"]);
    const got = new Set(lines);

    // Allow extra messages if any models add noise, but require our three
    for (const required of want) {
      expect(got.has(required)).toBe(true);
    }
  }, 180_000); // allow up to 3 minutes for network+LLM
});
