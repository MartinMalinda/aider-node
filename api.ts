// Add to aider-client.ts
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import {
  appendJSONInstruction,
  extractShellCommands,
  tokenizeCmd,
  validateCommand,
} from "./utils";

type ChangeReport = {
  created: string[];
  modified: string[];
  deleted: string[];
  renamed: Array<{ from: string; to: string }>;
};

function parseNameStatus(output: string): ChangeReport {
  const created: string[] = [];
  const modified: string[] = [];
  const deleted: string[] = [];
  const renamed: Array<{ from: string; to: string }> = [];

  // output is NUL-delimited triplets/pairs
  const parts = output.split("\0").filter(Boolean);
  for (let i = 0; i < parts.length; ) {
    const code = parts[i++]; // e.g. "A", "M", "D", "R100", "R090"
    if (!code) break;

    if (code.startsWith("R")) {
      const from = parts[i++] || "";
      const to = parts[i++] || "";
      if (from && to) renamed.push({ from, to });
      continue;
    }

    const file = parts[i++] || "";
    if (!file) continue;

    if (code === "A") created.push(file);
    else if (code === "M") modified.push(file);
    else if (code === "D") deleted.push(file);
    else modified.push(file); // fallback
  }

  return { created, modified, deleted, renamed };
}

// ---------- Types ----------

export type Progress = {
  chunk: string; // raw chunk emitted by aider
  total: string; // accumulated stdout so far
};

export type ProgressFn = (progress: Progress) => void;

export interface AiderClientOptions {
  /** LLM model, e.g. "gpt-4o" or "anthropic/claude-3-7-sonnet" */
  model?: string;
  /** Path to aider binary, e.g. "/path/to/venv/bin/aider" */
  aiderPath?: string;
  /** Working directory (repo root) */
  cwd?: string;
  /** Extra environment variables (merged with process.env) */
  env?: Record<string, string>;
  /** Default args passed to every aider call */
  defaultArgs?: string[];
}

/** Options for patching or applying diffs */
export interface PatchOptions {
  dryRun?: boolean; // adds --dry-run
  autoCommits?: boolean; // adds --auto-commits
  yesAlways?: boolean; // adds --yes-always (default true)
  extraArgs?: string[]; // per-call CLI args
  onProgress?: ProgressFn; // stream stdout/stderr chunks
}

/** Result object returned by autopilotWithReport() */
export interface AutopilotResult {
  /** aider CLI output */
  output: string;
  /** Optional commit hash if --auto-commits was used */
  commit?: string;
  /** Parsed change report */
  changes: ChangeReport;
}

export class AiderClient {
  private model: string;
  private aiderPath: string;
  private cwd: string;
  private env: Record<string, string>;
  private defaultArgs: string[];

  constructor(opts: AiderClientOptions = {}) {
    this.model = opts.model ?? "gpt-4o";
    this.aiderPath = opts.aiderPath ?? "aider";
    this.cwd = opts.cwd ?? process.cwd();
    this.env = { ...process.env, ...opts.env };
    this.defaultArgs = opts.defaultArgs ?? [];
  }

  private run(
    args: string[],
    onProgress?: ProgressFn,
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const proc = spawn(this.aiderPath, args, {
        cwd: this.cwd,
        env: this.env,
        stdio: ["ignore", "pipe", "pipe"],
      });

      let stdout = "";
      let stderr = "";

      proc.stdout.on("data", (d) => {
        const s = d.toString();
        stdout += s;
        onProgress?.({ chunk: s, total: stdout });
      });
      proc.stderr.on("data", (d) => {
        const s = d.toString();
        stderr += s;
        onProgress?.({ chunk: s, total: stdout });
      });

      proc.on("error", reject);
      proc.on("close", (code) => resolve({ code: code ?? 0, stdout, stderr }));
    });
  }

  async patchFile(filePath: string, prompt: string, opts: PatchOptions = {}) {
    const args = [
      "--model",
      this.model,
      "--message",
      prompt,
      "--file",
      filePath,
      ...(opts.yesAlways === false ? [] : ["--yes-always"]),
      ...(opts.autoCommits ? ["--auto-commits"] : []),
      ...(opts.dryRun ? ["--dry-run"] : []),
      ...this.defaultArgs,
      ...(opts.extraArgs ?? []),
    ];

    const { code, stdout, stderr } = await this.run(args, opts.onProgress);
    if (code !== 0)
      throw new Error(
        (stderr || stdout || `aider exited with code ${code}`).trim(),
      );
    return { output: stdout };
  }

  async applyPatchFile(patchPath: string, opts: PatchOptions = {}) {
    const args = [
      "--apply",
      patchPath,
      ...(opts.yesAlways === false ? [] : ["--yes-always"]),
      ...this.defaultArgs,
      ...(opts.extraArgs ?? []),
    ];
    const { code, stdout, stderr } = await this.run(args, opts.onProgress);
    if (code !== 0) throw new Error((stderr || stdout || "").trim());
    return { output: stdout };
  }

  async createFile(
    filePath: string,
    content: string,
    { overwrite = false }: { overwrite?: boolean } = {},
  ) {
    const abs = path.isAbsolute(filePath)
      ? filePath
      : path.join(this.cwd, filePath);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    if (!overwrite) {
      try {
        await fs.access(abs);
        throw new Error(`File already exists: ${filePath}`);
      } catch {
        /* not exists -> ok */
      }
    }
    await fs.writeFile(abs, content, "utf8");
  }

  async upsertFile(
    filePath: string,
    content: string,
  ): Promise<{ created: boolean }> {
    const abs = path.isAbsolute(filePath)
      ? filePath
      : path.join(this.cwd, filePath);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    let created = false;
    try {
      await fs.access(abs);
    } catch {
      created = true;
    }
    await fs.writeFile(abs, content, "utf8");
    return { created };
  }

  async autopilot(
    prompt: string,
    opts: {
      files?: string[];
      read?: string[];
      autoCommits?: boolean;
      dryRun?: boolean;
      subtreeOnly?: boolean;
      yesAlways?: boolean;
      extraArgs?: string[];
      onProgress?: ProgressFn;
    } = {},
  ) {
    const {
      files = [],
      read = [],
      autoCommits = true,
      dryRun = false,
      subtreeOnly = false,
      yesAlways = true,
      extraArgs = [],
      onProgress,
    } = opts;

    const args: string[] = [
      "--model",
      this.model,
      "--message",
      prompt,
      ...(yesAlways ? ["--yes-always"] : []),
      ...(subtreeOnly ? ["--subtree-only"] : []),
      ...(autoCommits && !dryRun ? ["--auto-commits"] : []),
      ...(dryRun ? ["--dry-run"] : []),
      ...this.defaultArgs,
      ...extraArgs,
    ];

    for (const f of files) args.push("--file", f);
    for (const r of read) args.push("--read", r);

    const { code, stdout, stderr } = await this.run(args, onProgress);
    if (code !== 0)
      throw new Error(
        (stderr || stdout || `aider exited with code ${code}`).trim(),
      );
    return { output: stdout };
  }

  private async git(
    args: string[],
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const proc = spawn("git", args, {
        cwd: this.cwd,
        env: this.env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "",
        err = "";
      proc.stdout.on("data", (d) => (out += d));
      proc.stderr.on("data", (d) => (err += d));
      proc.on("error", reject);
      proc.on("close", (code) =>
        resolve({ code: code ?? 0, stdout: out, stderr: err }),
      );
    });
  }

  private async gitHead(): Promise<string | null> {
    const { code, stdout } = await this.git(["rev-parse", "HEAD"]);
    return code === 0 ? stdout.trim() : null;
  }

  private async diffRange(
    oldRef: string,
    newRef: string,
  ): Promise<ChangeReport> {
    // NUL-delimited, includes renames
    const { code, stdout, stderr } = await this.git([
      "diff",
      "--name-status",
      "-z",
      "--find-renames",
      `${oldRef}..${newRef}`,
    ]);
    if (code !== 0) throw new Error(stderr || "git diff failed");
    return parseNameStatus(stdout);
  }

  private async diffWorkingTree(): Promise<ChangeReport> {
    // Unstaged + staged (index vs working + HEAD vs index)
    // Combine both to reflect what Aider changed without commit.
    const acc: ChangeReport = {
      created: [],
      modified: [],
      deleted: [],
      renamed: [],
    };

    const merge = (r: ChangeReport) => {
      acc.created.push(...r.created);
      acc.modified.push(...r.modified);
      acc.deleted.push(...r.deleted);
      acc.renamed.push(...r.renamed);
    };

    const parseStatus = (out: string) => {
      // porcelain -z v1: entries like "XY NUL path [NUL orig-path]"
      // We’ll reduce to A/M/D/R semantics for simplicity.
      const parts = out.split("\0").filter(Boolean);
      const created: string[] = [],
        modified: string[] = [],
        deleted: string[] = [],
        renamed: Array<{ from: string; to: string }> = [];
      for (let i = 0; i < parts.length; ) {
        const xy = parts[i++];
        if (!xy) break;
        const path1 = parts[i++] || "";
        let path2: string | undefined;

        const x = xy[0],
          y = xy[1];
        const status = x !== " " ? x : y; // prefer index status, else worktree

        if (status === "R") {
          path2 = parts[i++] || "";
          renamed.push({ from: path2 || path1, to: path1 });
        } else if (status === "A") created.push(path1);
        else if (status === "D") deleted.push(path1);
        else if (status === "M" || status === "T") modified.push(path1);
        else if (status === "?") created.push(path1); // untracked
      }
      return { created, modified, deleted, renamed };
    };

    const a = await this.git(["status", "--porcelain", "-z"]);
    if (a.code === 0) merge(parseStatus(a.stdout));
    return acc;
  }

  /** Fire-and-forget repo changes with optional scoping. Returns change report + commit hash (if any). */
  async runPrompt(
    prompt: string,
    opts: {
      files?: string[];
      read?: string[];
      autoCommits?: boolean;
      dryRun?: boolean;
      subtreeOnly?: boolean;
      yesAlways?: boolean;
      extraArgs?: string[];
      onProgress?: (p: { chunk: string; total: string }) => void;
      execShellSuggestions?: { allow: string[]; dryRun?: boolean }; // <— new
    } = {},
  ): Promise<{ output: string; commit?: string; changes: ChangeReport }> {
    const {
      files = [],
      read = [],
      autoCommits = true,
      dryRun = false,
      subtreeOnly = false,
      yesAlways = true,
      extraArgs = [],
      onProgress,
      execShellSuggestions, // <— new
    } = opts;

    const beforeHead = autoCommits && !dryRun ? await this.gitHead() : null;

    const args: string[] = [
      "--model",
      this.model,
      "--message",
      appendJSONInstruction(prompt, execShellSuggestions?.allow || []),
      ...(yesAlways ? ["--yes-always"] : []),
      ...(subtreeOnly ? ["--subtree-only"] : []),
      ...(autoCommits && !dryRun ? ["--auto-commits"] : []),
      ...(dryRun ? ["--dry-run"] : []),
      ...this.defaultArgs,
      ...extraArgs,
    ];
    for (const f of files) args.push("--file", f);
    for (const r of read) args.push("--read", r);

    const { code, stdout, stderr } = await this.run(args, onProgress);
    if (code !== 0) {
      throw new Error(
        (stderr || stdout || `aider exited with code ${code}`).trim(),
      );
    }

    // --- NEW: execute suggested shell command if requested ---
    if (!dryRun && execShellSuggestions?.allow?.length) {
      // first try structured JSON extraction
      const jsonCmds = extractShellCommands(stdout) || []; // adjust this to return string[] lines or argv[][]
      const cmds = Array.isArray(jsonCmds[0])
        ? jsonCmds
        : [jsonCmds].filter(Boolean);

      for (const raw of cmds) {
        const argv = Array.isArray(raw) ? raw : tokenizeCmd(raw);
        if (!argv) continue;

        const { ok } = validateCommand(argv, execShellSuggestions.allow);
        if (!ok) continue;

        // simple repo jail
        for (const arg of argv.slice(1)) {
          const abs = path.resolve(this.cwd, arg);
          if (!abs.startsWith(this.cwd)) {
            throw new Error(`Refusing to operate outside repo: ${arg}`);
          }
        }

        if (!execShellSuggestions.dryRun) {
          await new Promise<void>((resolve, reject) => {
            const proc = spawn(argv[0], argv.slice(1), {
              cwd: this.cwd,
              env: this.env,
              stdio: ["ignore", "inherit", "inherit"],
            });
            proc.on("error", reject);
            proc.on("close", (c) =>
              c === 0 ? resolve() : reject(new Error(`${argv[0]} exited ${c}`)),
            );
          });
        }
      }

      // if we actually ran any commands, reflect them in git
      if (cmds.length && autoCommits && !execShellSuggestions.dryRun) {
        await this.git(["add", "-A"]);
        const headNow = await this.gitHead();
        if (beforeHead && headNow && headNow !== beforeHead) {
          // aider committed something already → amend into same commit
          await this.git(["commit", "--amend", "--no-edit"]);
        } else {
          await this.git(["commit", "-m", "apply suggested shell command"]);
        }
      }
    }

    if (dryRun) {
      return {
        output: stdout,
        changes: { created: [], modified: [], deleted: [], renamed: [] },
      };
    }

    if (autoCommits) {
      const afterHead = await this.gitHead();
      if (beforeHead && afterHead && beforeHead !== afterHead) {
        const changes = await this.diffRange(beforeHead, afterHead);
        return { output: stdout, commit: afterHead, changes };
      } else {
        const changes = await this.diffWorkingTree();
        return { output: stdout, commit: afterHead ?? undefined, changes };
      }
    } else {
      const changes = await this.diffWorkingTree();
      return { output: stdout, changes };
    }
  }
}
