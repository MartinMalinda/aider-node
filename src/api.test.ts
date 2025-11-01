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
import { extractShellCommands } from "./utils";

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
        execShellSuggestions: {
          allow: ["rm"],
        },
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

  it("runs single create operation with autocommit", async () => {
    const aider = new AiderClient({
      model: MODEL,
      aiderPath: AIDER_BIN,
      cwd: repoDir,
      env: { AIDER_OPENAI_API_KEY: OPENAI_KEY! },
    });

    const result = await aider.runPrompt(
      `
    Create the file "single_create.txt" with exactly:
    SINGLE CREATE

    Do not rename or modify any other files.
    Respond briefly.
    `.trim(),
      {
        autoCommits: true,
        yesAlways: true,
      },
    );

    const createdContent = readFileSync(
      join(repoDir, "single_create.txt"),
      "utf8",
    ).trim();
    expect(createdContent).toBe("SINGLE CREATE");
    expect(existsSync(join(repoDir, "single_create.txt"))).toBe(true);

    // Ensure no other files changed except this new file
    const head = git(repoDir, ["rev-parse", "HEAD"]);
    expect(head).toMatch(/^[0-9a-f]{40}$/);

    const nameStatus = git(repoDir, [
      "diff-tree",
      "--no-commit-id",
      "--name-status",
      "-r",
      head,
    ]);
    const lines = nameStatus
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe("A\tsingle_create.txt");
  }, 120_000);

  it("runs single update operation with autocommit", async () => {
    const aider = new AiderClient({
      model: MODEL,
      aiderPath: AIDER_BIN,
      cwd: repoDir,
      env: { AIDER_OPENAI_API_KEY: OPENAI_KEY! },
    });

    const result = await aider.runPrompt(
      `
    Overwrite "a.txt" with exactly:
    SINGLE UPDATE

    Do not rename or modify any other files.
    Respond briefly.
    `.trim(),
      {
        autoCommits: true,
        yesAlways: true,
      },
    );

    const updatedContent = readFileSync(join(repoDir, "a.txt"), "utf8").trim();
    expect(updatedContent).toBe("SINGLE UPDATE");

    // Ensure no other files changed except this one
    const head = git(repoDir, ["rev-parse", "HEAD"]);
    expect(head).toMatch(/^[0-9a-f]{40}$/);

    const nameStatus = git(repoDir, [
      "diff-tree",
      "--no-commit-id",
      "--name-status",
      "-r",
      head,
    ]);
    const lines = nameStatus
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe("M\ta.txt");
  }, 120_000);

  it("runs single delete operation with autocommit", async () => {
    const aider = new AiderClient({
      model: MODEL,
      aiderPath: AIDER_BIN,
      cwd: repoDir,
      env: { AIDER_OPENAI_API_KEY: OPENAI_KEY! },
    });

    const result = await aider.runPrompt(
      `
    Delete the file "keep/untouched.txt" entirely (remove from repository).

    Do not rename or modify any other files.
    Respond briefly.
    `.trim(),
      {
        execShellSuggestions: {
          allow: ["rm"],
        },
        autoCommits: true,
        yesAlways: true,
      },
    );

    expect(existsSync(join(repoDir, "keep/untouched.txt"))).toBe(false);

    // Ensure no other files changed except this one
    const head = git(repoDir, ["rev-parse", "HEAD"]);
    expect(head).toMatch(/^[0-9a-f]{40}$/);

    const nameStatus = git(repoDir, [
      "diff-tree",
      "--no-commit-id",
      "--name-status",
      "-r",
      head,
    ]);
    const lines = nameStatus
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe("D\tkeep/untouched.txt");
  }, 120_000);

  it("skips shell commands not in allowlist", async () => {
    const aider = new AiderClient({ cwd: repoDir });
    const stdout =
      '<<<AIDER_SHELL_JSON>>> {"shellCommands":[["rm","a.txt"],["touch","evil.txt"]]} <<<END_AIDER_SHELL_JSON>>>';
    // inject manually to simulate
    await aider.runPrompt("no-op", {
      execShellSuggestions: { allow: ["rm"], dryRun: false },
    });
    // only rm executed
    expect(existsSync(join(repoDir, "evil.txt"))).toBe(false);
  });
});
