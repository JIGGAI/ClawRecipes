import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import type { TicketLane } from "./lanes";

// Keep generic recipes compatible. Either marker makes this a guarded board;
// a missing helper/runtime must fail closed, never fall back to direct writes.
export async function isGuardedTicketBoard(teamDir: string): Promise<boolean> {
  for (const relative of ["shared-context/ticket-flow.json", "scripts/ticket-transition.py", "shared-context/.ticket-transition-journal.json"]) {
    try {
      await fs.lstat(path.join(teamDir, relative));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return false;
}

function validateTransitionReceipt(payload: Record<string, unknown>, operation: string): void {
  if (payload.contract !== "ticket-transition-v1" || payload.operation !== operation ||
      typeof payload.from !== "string" || typeof payload.to !== "string" ||
      typeof payload.content !== "string" || typeof payload.revision !== "string" ||
      createHash("sha256").update(payload.content).digest("hex") !== payload.revision) {
    throw new Error("Invalid guarded ticket transition response");
  }
}

function transitionError(result: { stderr?: string; stdout?: string }): Error {
  return new Error((result.stderr || result.stdout || "Guarded ticket transition failed").trim());
}

export async function guardedTicketTransition(opts: {
  api?: OpenClawPluginApi;
  teamDir: string;
  ticket: string;
  operation: "assign" | "move" | "take" | "handoff";
  lane?: TicketLane;
  owner?: string;
  dryRun?: boolean;
  expectedRevision?: string;
}): Promise<{ srcPath: string; destPath: string; moved: boolean } | null> {
  if (!(await isGuardedTicketBoard(opts.teamDir))) return null;
  if (opts.lane === "done") {
    throw new Error("Done transitions are synchronizer-owned; run the configured closeout helper");
  }
  const helper = path.join(opts.teamDir, "scripts", "ticket-transition.py");
  try {
    await fs.access(helper);
  } catch {
    throw new Error("Guarded ticket board requires scripts/ticket-transition.py; refusing direct mutation");
  }
  const system = opts.api?.runtime?.system;
  if (!system?.runCommandWithTimeout) {
    throw new Error("Guarded ticket transition requires the OpenClaw command runtime");
  }
  // Negotiate the crash-recovery seam before mutation. Older helpers share the
  // original transition receipt version but must not silently bypass recovery.
  const recovered = await system.runCommandWithTimeout(
    ["python3", helper, "--root", opts.teamDir, "--reconcile", "--json"],
    { cwd: opts.teamDir, timeoutMs: 30_000 },
  );
  if (recovered.code !== 0) throw transitionError(recovered);
  const recoveryReceipt = JSON.parse(recovered.stdout);
  if (recoveryReceipt.contract !== "ticket-transition-recovery-v1" || typeof recoveryReceipt.recovered !== "boolean") {
    throw new Error("Invalid guarded ticket recovery response");
  }
  // The helper resolves the ticket and reads owner/lane/actionability only AFTER
  // acquiring .ticket-board.lock. No pre-lock read/modify/write in Recipes.
  const argv = ["python3", helper, "--root", opts.teamDir, "--ticket", opts.ticket,
    "--operation", opts.operation, "--json"];
  if (opts.lane) argv.push("--to-lane", opts.lane);
  if (opts.owner) argv.push("--owner", opts.owner);
  if (opts.dryRun) argv.push("--dry-run");
  if (opts.expectedRevision !== undefined) argv.push("--expected-revision", opts.expectedRevision);
  const result = await system.runCommandWithTimeout(argv, {
    cwd: opts.teamDir, timeoutMs: 30_000,
  });
  if (result.code !== 0) {
    throw transitionError(result);
  }
  const payload = JSON.parse(result.stdout);
  validateTransitionReceipt(payload, opts.operation);
  return { srcPath: payload.from, destPath: payload.to, moved: payload.from !== payload.to };
}
