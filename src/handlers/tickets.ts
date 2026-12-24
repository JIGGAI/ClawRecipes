import { handleTicketService, TICKET_SERVICE_CONTRACT } from "../lib/ticket-service";
import path from "node:path";
import fs from "node:fs/promises";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { ensureDir, fileExists, writeFileSafely } from "../lib/fs-utils";
import { findTicketFile, handoffTicket, takeTicket } from "../lib/ticket-workflow";
import { ticketStageDir } from "../lib/lanes";
import { computeNextTicketNumber, TICKET_FILENAME_REGEX } from "../lib/ticket-finder";
import { resolveTeamContext, resolveTeamDir } from "../lib/workspace";
import { withWorkflowSchedulerLock } from "../lib/workflows/workflow-scheduler-lock";
import { VALID_ROLES, VALID_STAGES } from "../lib/constants";
import { guardedTicketTransition, isGuardedTicketBoard } from "../lib/ticket-transition";
import { scheduleManifestRegeneration } from "../lib/kitchen-manifest";

export function patchTicketField(md: string, key: string, value: string): string {
  const lineRe = new RegExp(`^${key}:\\s.*$`, "m");
  if (md.match(lineRe)) return md.replace(lineRe, `${key}: ${value}`);
  return md.replace(/^(# .+\n)/, `$1\n${key}: ${value}\n`);
}

export function patchTicketOwner(md: string, owner: string): string {
  return patchTicketField(md, "Owner", owner);
}

export function patchTicketStatus(md: string, status: string): string {
  return patchTicketField(md, "Status", status);
}

type TicketRow = { stage: "backlog" | "in-progress" | "testing" | "done"; number: number | null; id: string; file: string };

/**
 * List tickets for a team (backlog, in-progress, testing, done).
 * @param api - OpenClaw plugin API
 * @param options - teamId
 * @returns Grouped tickets by stage
 */
async function readTicketsUnlocked(api: OpenClawPluginApi, options: { teamId: string }) {
  const teamId = String(options.teamId);
  const { teamDir } = await resolveTeamContext(api, teamId);
  const dirs = {
    backlog: ticketStageDir(teamDir, "backlog"),
    inProgress: ticketStageDir(teamDir, "in-progress"),
    testing: ticketStageDir(teamDir, "testing"),
    done: ticketStageDir(teamDir, "done"),
  } as const;
  const readTickets = async (dir: string, stage: "backlog" | "in-progress" | "testing" | "done") => {
    if (!(await fileExists(dir))) return [] as TicketRow[];
    const files = (await fs.readdir(dir)).filter((f) => f.endsWith(".md")).sort();
    return files.map((f) => {
      const m = f.match(TICKET_FILENAME_REGEX);
      return {
        stage,
        number: m ? Number(m[1]) : null,
        id: m ? `${m[1]}-${m[2]}` : f.replace(/\.md$/, ""),
        file: path.join(dir, f),
      };
    });
  };
  const backlog = await readTickets(dirs.backlog, "backlog");
  const inProgress = await readTickets(dirs.inProgress, "in-progress");
  const testing = await readTickets(dirs.testing, "testing");
  const done = await readTickets(dirs.done, "done");
  return {
    teamId,
    tickets: [...backlog, ...inProgress, ...testing, ...done],
    backlog,
    inProgress,
    testing,
    done,
  };
}

export async function handleTickets(api: OpenClawPluginApi, options: { teamId: string }) {
  const teamDir = resolveTeamDir(api, options.teamId);
  if (!await isGuardedTicketBoard(teamDir)) return readTicketsUnlocked(api, options);
  return withWorkflowSchedulerLock(teamDir, () => readTicketsUnlocked(api, options));
}

/**
 * Move a ticket between backlog/in-progress/testing/done.
 * @param api - OpenClaw plugin API
 * @param options - teamId, ticket, to stage, optional completed, dryRun
 * @returns Plan (dryRun) or result with from/to paths
 */
export async function handleMoveTicket(
  api: OpenClawPluginApi,
  options: { teamId: string; ticket: string; to: string; completed?: boolean; dryRun?: boolean },
) {
  const teamId = String(options.teamId);
  const { teamDir } = await resolveTeamContext(api, teamId);
  const dest = String(options.to);
  if (!(VALID_STAGES as readonly string[]).includes(dest)) {
    throw new Error("--to must be one of: backlog, in-progress, testing, done");
  }
  const guarded = await guardedTicketTransition({
    api, teamDir, ticket: options.ticket, operation: "move",
    lane: dest as "backlog" | "in-progress" | "testing" | "done", dryRun: options.dryRun,
  });
  if (guarded) {
    const plan = { from: guarded.srcPath, to: guarded.destPath };
    if (options.dryRun) return { ok: true as const, plan };
    scheduleManifestRegeneration(api);
    return { ok: true, ...plan };
  }
  const srcPath = await findTicketFile(teamDir, options.ticket);
  if (!srcPath) throw new Error(`Ticket not found: ${options.ticket}`);
  const destDir = ticketStageDir(teamDir, dest as "backlog" | "in-progress" | "testing" | "done");
  await ensureDir(destDir);
  const filename = path.basename(srcPath);
  const destPath = path.join(destDir, filename);
  const plan = { from: srcPath, to: destPath };
  if (options.dryRun) return { ok: true as const, plan };
  const patchStatus = (md: string) => {
    const nextStatus =
      dest === "backlog" ? "queued" : dest === "in-progress" ? "in-progress" : dest === "testing" ? "testing" : "done";
    let out = md;
    if (out.match(/^Status:\s.*$/m)) out = out.replace(/^Status:\s.*$/m, `Status: ${nextStatus}`);
    else out = out.replace(/^(# .+\n)/, `$1\nStatus: ${nextStatus}\n`);
    if (dest === "done" && options.completed) {
      const completed = new Date().toISOString();
      if (out.match(/^Completed:\s.*$/m)) out = out.replace(/^Completed:\s.*$/m, `Completed: ${completed}`);
      else out = out.replace(/^Status:.*$/m, (m) => `${m}\nCompleted: ${completed}`);
    }
    return out;
  };
  const md = await fs.readFile(srcPath, "utf8");
  const patched = patchStatus(md);
  await fs.writeFile(srcPath, patched, "utf8");
  if (srcPath !== destPath) await fs.rename(srcPath, destPath);

  // Assignment stubs are deprecated; no archival behavior.

  scheduleManifestRegeneration(api);
  return { ok: true, from: srcPath, to: destPath };
}

/**
 * Assign a ticket to an owner (updates Owner: only; assignment stubs are deprecated).
 * @param api - OpenClaw plugin API
 * @param options - teamId, ticket, owner, optional dryRun
 * @returns Plan (dryRun) or ok with plan
 */
export async function handleAssign(
  api: OpenClawPluginApi,
  options: { teamId: string; ticket: string; owner: string; dryRun?: boolean },
) {
  const teamId = String(options.teamId);
  const { teamDir } = await resolveTeamContext(api, teamId);
  const owner = String(options.owner);
  if (!([...VALID_ROLES, "dev-2"] as readonly string[]).includes(owner)) {
    throw new Error("--owner must be one of: dev, dev-2, devops, lead, test");
  }
  const guarded = await guardedTicketTransition({
    api, teamDir, ticket: options.ticket, operation: "assign", owner, dryRun: options.dryRun,
  });
  if (guarded) return { ok: true, plan: { ticketPath: guarded.destPath, owner } };
  const ticketPath = await findTicketFile(teamDir, options.ticket);
  if (!ticketPath) throw new Error(`Ticket not found: ${options.ticket}`);
  // Previously parsed for assignment-stub ids; assignment stubs are deprecated.
  const plan = { ticketPath, owner };
  if (options.dryRun) return { ok: true, plan };
  const patchOwner = (md: string) => {
    if (md.match(/^Owner:\s.*$/m)) return md.replace(/^Owner:\s.*$/m, `Owner: ${owner}`);
    return md.replace(/^(# .+\n)/, `$1\nOwner: ${owner}\n`);
  };
  const md = await fs.readFile(ticketPath, "utf8");
  const nextMd = patchOwner(md);
  await fs.writeFile(ticketPath, nextMd, "utf8");
  // Assignment stubs are deprecated; do not create/update work/assignments/*.md.
  return { ok: true, plan };
}

async function dryRunTicketMove(
  teamDir: string,
  ticket: string,
  lane: "in-progress" | "testing"
): Promise<{ from: string; to: string }> {
  const srcPath = await findTicketFile(teamDir, ticket);
  if (!srcPath) throw new Error(`Ticket not found: ${ticket}`);
  const filename = path.basename(srcPath);
  const destPath = path.join(ticketStageDir(teamDir, lane), filename);
  return { from: srcPath, to: destPath };
}

async function resolveTeamAndValidateRole(
  api: OpenClawPluginApi,
  teamId: string,
  role: string,
  optionName: string
): Promise<{ teamDir: string }> {
  const { teamDir } = await resolveTeamContext(api, teamId);
  if (!([...VALID_ROLES, "dev-2"] as readonly string[]).includes(role)) {
    throw new Error(`--${optionName} must be one of: dev, dev-2, devops, lead, test`);
  }
  return { teamDir };
}

/**
 * Assign ticket to owner and move to in-progress.
 * @param api - OpenClaw plugin API
 * @param options - teamId, ticket, optional owner, overwrite, dryRun
 * @returns Plan (dryRun) or result with paths and assignment
 */
export async function handleTake(
  api: OpenClawPluginApi,
  options: { teamId: string; ticket: string; owner?: string; overwrite?: boolean; dryRun?: boolean },
) {
  const teamId = String(options.teamId);
  const owner = String(options.owner ?? "dev");
  const { teamDir } = await resolveTeamAndValidateRole(api, teamId, owner, "owner");
  if (options.dryRun && !(await isGuardedTicketBoard(teamDir))) {
    const plan = await dryRunTicketMove(teamDir, options.ticket, "in-progress");
    return { plan: { ...plan, owner } };
  }
  const result = await takeTicket({
    api, dryRun: options.dryRun, teamDir,
    ticket: options.ticket,
    owner,
    overwriteAssignment: !!options.overwrite,
  });
  return options.dryRun ? { plan: { from: result.srcPath, to: result.destPath, owner } } : result;
}

/**
 * Move ticket to testing and assign to tester (QA handoff).
 * @param api - OpenClaw plugin API
 * @param options - teamId, ticket, optional tester, overwrite, dryRun
 * @returns Plan (dryRun) or result with paths and assignment
 */
export async function handleHandoff(
  api: OpenClawPluginApi,
  options: { teamId: string; ticket: string; tester?: string; overwrite?: boolean; dryRun?: boolean },
) {
  const teamId = String(options.teamId);
  const tester = String(options.tester ?? "test");
  const { teamDir } = await resolveTeamAndValidateRole(api, teamId, tester, "tester");
  if (options.dryRun && !(await isGuardedTicketBoard(teamDir))) {
    const plan = await dryRunTicketMove(teamDir, options.ticket, "testing");
    return {
      plan: { ...plan, tester, note: plan.from.includes("testing") ? "already-in-testing" : "move-to-testing" },
    };
  }
  const result = await handoffTicket({
    api, dryRun: options.dryRun, teamDir,
    ticket: options.ticket,
    tester,
    overwriteAssignment: !!options.overwrite,
  });
  return options.dryRun ? { plan: { from: result.srcPath, to: result.destPath, tester } } : result;
}

/**
 * Turn a request into inbox + backlog ticket(s) + assignment stubs.
 * @param api - OpenClaw plugin API
 * @param options - teamId, requestText, optional owner, dryRun
 * @returns Plan (dryRun) or result with wrote paths and nudgeQueued
 */
export async function handleDispatch(
  api: OpenClawPluginApi,
  options: { teamId: string; requestText: string; owner?: string; dryRun?: boolean },
) {
  const teamId = String(options.teamId);
  const { teamDir } = await resolveTeamContext(api, teamId);
  const owner = String(options.owner ?? "dev");
  if (!([...VALID_ROLES, "dev-2"] as readonly string[]).includes(owner)) {
    throw new Error("--owner must be one of: dev, dev-2, devops, lead, test");
  }
  const requestText = options.requestText.trim();
  if (!requestText) throw new Error("Request cannot be empty");
  if (await isGuardedTicketBoard(teamDir)) {
    // Number allocation, canonical create and inbox link are one board-locked
    // service transaction. No legacy direct-write or notification fallback.
    const result = await handleTicketService(api, {
      teamId, contract: TICKET_SERVICE_CONTRACT,
      requestJson: JSON.stringify({ operation: 'intake', requestText, owner, dryRun: !!options.dryRun }),
    });
    if (!options.dryRun) scheduleManifestRegeneration(api);
    return result;
  }
  const inboxDir = path.join(teamDir, "inbox");
  const backlogDir = ticketStageDir(teamDir, "backlog");
  // Assignment stubs are deprecated; do not create work/assignments/*.
  // Keep old stubs if they exist (migration will move them to work/assignments.__deprecated__/).
  const slugify = (s: string) =>
    s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "").slice(0, 60) || "request";
  const nowKey = () => {
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  };
  const ticketNum = await computeNextTicketNumber(teamDir);
  const ticketNumStr = String(ticketNum).padStart(4, "0");
  const title = requestText.length > 80 ? requestText.slice(0, 77) + "…" : requestText;
  const baseSlug = slugify(title);
  const inboxPath = path.join(inboxDir, `${nowKey()}-${baseSlug}.md`);
  const ticketPath = path.join(backlogDir, `${ticketNumStr}-${baseSlug}.md`);
  const receivedIso = new Date().toISOString();
  const inboxMd = `# Inbox — ${teamId}\n\nReceived: ${receivedIso}\n\n## Request\n${requestText}\n\n## Proposed work\n- Ticket: ${ticketNumStr}-${baseSlug}\n- Owner: ${owner}\n\n## Links\n- Ticket: ${path.relative(teamDir, ticketPath)}\n`;
  const backlogStatus = await isGuardedTicketBoard(teamDir) ? "backlog" : "queued";
  const ticketMd = `# ${ticketNumStr}-${baseSlug}\n\nCreated: ${receivedIso}\nOwner: ${owner}\nStatus: ${backlogStatus}\nInbox: ${path.relative(teamDir, inboxPath)}\n\n## Context\n${requestText}\n\n## Requirements\n- (fill in)\n\n## Acceptance criteria\n- (fill in)\n\n## Tasks\n- [ ] (fill in)\n\n## Comments\n- (use this section for @mentions, questions, decisions, and dated replies)\n`;
  const plan = {
    teamId,
    request: requestText,
    files: [
      { path: inboxPath, kind: "inbox", summary: title },
      { path: ticketPath, kind: "backlog-ticket", summary: title },
    ],
  };
  if (options.dryRun) return { ok: true as const, plan };
  await ensureDir(inboxDir);
  await ensureDir(backlogDir);
  await writeFileSafely(inboxPath, inboxMd, "createOnly");
  await writeFileSafely(ticketPath, ticketMd, "createOnly");
  let nudgeQueued = false;
  try {
    const leadAgentId = `${teamId}-lead`;
    api.runtime.system.enqueueSystemEvent(
      [
        `Dispatch created new intake for team: ${teamId}`,
        `- Inbox: ${path.relative(teamDir, inboxPath)}`,
        `- Backlog: ${path.relative(teamDir, ticketPath)}`,
        // Assignment stubs are deprecated; no assignment artifact is created.

        `Action: please triage/normalize the ticket (fill Requirements/AC/tasks) and move it through the workflow.`,
      ].join("\n"),
      { sessionKey: `agent:${leadAgentId}:main` },
    );
    nudgeQueued = true;
  } catch {
    // Non-critical: enqueueSystemEvent may be unavailable or fail (e.g. in tests, headless).
    // Dispatch still succeeds; nudgeQueued stays false so caller knows the nudge was skipped.
    nudgeQueued = false;
  }
  scheduleManifestRegeneration(api);
  return { ok: true as const, wrote: plan.files.map((f) => f.path), nudgeQueued };
}

// Assignment stubs are deprecated and preserved only via migration to work/assignments.__deprecated__/.
// This handler is intentionally removed to avoid continuing stub semantics.
// (If you need to clean up legacy stubs, do it via a one-time migration script.)
