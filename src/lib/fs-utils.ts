import path from "node:path";
import fs from "node:fs/promises";
import { execFile } from "node:child_process";
import { HELPER_SCAFFOLD_PYTHON } from "./helper-generation";

/**
 * Check if a path exists (file or directory).
 * Uses fs.stat for consistency across the codebase.
 */
export async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.stat(p);
    return true;
  } catch {
    return false;
  }
}

export async function ensureDir(p: string): Promise<void> {
  await fs.mkdir(p, { recursive: true });
}

/**
 * Write content to a file, with optional createOnly mode.
 */
export async function writeFileSafely(
  p: string,
  content: string,
  mode: "createOnly" | "overwrite"
): Promise<{ wrote: boolean; reason: "exists" | "ok" }> {
  // The helper writer shares the installer admission lock from first provisioning
  // through write completion. There is no asynchronous check-then-write gap.
  const absolute = path.resolve(p);
  const helperRoot = path.basename(path.dirname(absolute)) === "scripts"
    && ["ticket-transition.py", "operational_policy.py"].includes(path.basename(absolute));
  if (absolute.split(path.sep).includes(".ticket-helper")) {
    throw new Error("Managed helper artifacts require recipes helper-install");
  }
  if (helperRoot) {
    return new Promise((resolve, reject) => {
      const child = execFile("python3", ["-c", HELPER_SCAFFOLD_PYTHON, absolute, mode], { timeout: 30000 }, (error, stdout, stderr) => {
        if (error) { reject(new Error(stderr.trim() || error.message)); return; }
        try { resolve(JSON.parse(stdout)); } catch (parseError) { reject(parseError); }
      });
      // Content is data on stdin, not source or a shell/argument-length dependency.
      child.stdin?.on("error", () => { /* execFile reports early process failure */ });
      child.stdin?.end(content);
    });
  }
  if (mode === "createOnly" && (await fileExists(p))) return { wrote: false, reason: "exists" };
  await ensureDir(path.dirname(p));
  await fs.writeFile(p, content, "utf8");
  return { wrote: true, reason: "ok" };
}
