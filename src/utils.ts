// --- add near the top (helpers) ---
export function extractShellCommands(output: string): string[][] {
  const START = "<<<AIDER_SHELL_JSON>>>";
  const END = "<<<END_AIDER_SHELL_JSON>>>";
  const start = output.indexOf(START);
  const end = output.indexOf(END, start + START.length);

  // --- JSON block path ---
  if (start !== -1 && end !== -1) {
    const jsonText = output.slice(start + START.length, end).trim();
    try {
      const obj = JSON.parse(jsonText);
      if (
        obj &&
        Array.isArray(obj.shellCommands) &&
        obj.shellCommands.every(
          (a) => Array.isArray(a) && a.every((x) => typeof x === "string"),
        )
      ) {
        return obj.shellCommands as string[][];
      }
    } catch {
      // fall through to plain extraction
    }
  }

  // --- fallback: old “you can use the following shell command” pattern ---
  const marker = "you can use the following shell";
  const i = output.toLowerCase().lastIndexOf(marker);
  if (i === -1) return [];
  const tail = output
    .slice(i)
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);

  for (let j = tail.length - 1; j >= 0; j--) {
    const line = tail[j];
    if (!line || line.startsWith("```") || /^[-─\s]+$/.test(line)) continue;
    return [[line]]; // wrap single line in outer array for uniform shape
  }

  return [];
}

export function tokenizeCmd(line: string): string[] | null {
  // very small tokenizer that respects "double" and 'single' quotes; no escapes
  const args: string[] = [];
  let cur = "",
    quote: '"' | "'" | null = null;
  for (let k = 0; k < line.length; k++) {
    const ch = line[k];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
    } else {
      if (ch === '"' || ch === "'") quote = ch as '"' | "'";
      else if (/\s/.test(ch)) {
        if (cur) {
          args.push(cur);
          cur = "";
        }
      } else {
        cur += ch;
      }
    }
  }
  if (quote) return null; // unbalanced quotes
  if (cur) args.push(cur);
  return args.length ? args : null;
}

export function isSafeArg(s: string): boolean {
  // allow alnum, / . _ - and space inside quoted tokens; block metacharacters
  // no pipes, redirections, subshells, glob stars, etc.
  return /^[a-zA-Z0-9_./-]+$/.test(s) && !s.startsWith("-");
}

export function validateCommand(
  argv: string[],
  allowlist: string[],
): { ok: boolean; reason?: string } {
  if (argv.length === 0) return { ok: false, reason: "empty command" };
  const cmd = argv[0];
  if (!allowlist.includes(cmd))
    return { ok: false, reason: `not allowed: ${cmd}` };
  // all args must be "safe"
  for (let i = 1; i < argv.length; i++) {
    if (!isSafeArg(argv[i]))
      return { ok: false, reason: `unsafe arg: ${argv[i]}` };
  }
  return { ok: true };
}

const START = "<<<AIDER_SHELL_JSON>>>";
const END = "<<<END_AIDER_SHELL_JSON>>>";

function extractShellJSON(stdout: string): string[][] {
  const i = stdout.lastIndexOf(START);
  if (i === -1) return [];
  const j = stdout.indexOf(END, i);
  if (j === -1) return [];
  const json = stdout.slice(i + START.length, j).trim();
  try {
    const obj = JSON.parse(json);
    if (!obj || !Array.isArray(obj.shellCommands)) return [];
    // normalize to string[][]
    return obj.shellCommands.filter(
      (a: unknown) => Array.isArray(a) && a.every((x) => typeof x === "string"),
    ) as string[][];
  } catch {
    return [];
  }
}

function validateAllowed(argv: string[], allow = ["rm", "mv"]): boolean {
  if (!argv.length) return false;
  if (!allow.includes(argv[0])) return false;
  // harden: no options, no metachars
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("-")) return false;
    if (!/^[A-Za-z0-9._/:-]+$/.test(a)) return false;
  }
  return true;
}

export function appendJSONInstruction(prompt: string, allow: string[]): string {
  let spec = "";
  if (allow.length) {
    spec = `
    If you decide shell actions are needed, do NOT execute them.
    Append exactly this JSON block at the very end of your message:

    <<<AIDER_SHELL_JSON>>>
    {"shellCommands":[["cmd","arg1","arg2"], ...]}
    <<<END_AIDER_SHELL_JSON>>>

    Allowed commands only: ${allow.join(", ")}.
    No commentary, no formatting, no code fences.
    `.trim();
  }

  return `${prompt}\n\n${spec}`;
}
