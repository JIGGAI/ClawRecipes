import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import { guardedTicketTransition } from "../src/lib/ticket-transition";
import { handleTicketService } from "../src/lib/ticket-service";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import YAML from "yaml";
import { beforeEach, afterEach, describe, expect, test } from "vitest";
import { handleAssign, handleMoveTicket, handleTake, handleHandoff, handleDispatch } from "../src/handlers/tickets";
import { takeTicket } from "../src/lib/ticket-workflow";

const run = promisify(execFile);
let base: string, teamDir: string, api: any;
const teamId = "fixture";
const recipeSource = await fs.readFile(path.resolve("recipes/default/development-team.md"), "utf8");
const recipe = YAML.parse(recipeSource.slice(4, recipeSource.indexOf("\n---\n", 4)));
const ticketPath = (lane: string, id: string) => path.join(teamDir, "work", lane, id + "-fixture.md");
async function ticket(lane: string, id: string, owner: string, extra = "") {
  await fs.writeFile(ticketPath(lane, id), "# Fixture\nOwner: " + owner + "\nStatus: " + lane + "\n" + extra);
}
async function command(args: string[]) {
  return api.runtime.system.runCommandWithTimeout(["python3", path.join(teamDir, "scripts/ticket-transition.py"), "--root", teamDir, ...args]);
}
beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), "guarded-ticket-"));
  teamDir = path.join(base, "workspace-fixture");
  for (const dir of ["scripts", "shared-context", "work/backlog", "work/in-progress", "work/testing", "work/done"]) {
    await fs.mkdir(path.join(teamDir, dir), { recursive: true });
  }
  for (const [file, key] of [["ticket-transition.py", "team.scripts_ticket_transition_py"], ["operational_policy.py", "team.scripts_operational_policy_py"]]) {
    await fs.writeFile(path.join(teamDir, "scripts", file), recipe.templates[key]);
  }
  await fs.writeFile(path.join(teamDir, "shared-context/ticket-flow.json"), "{}");
  api = {
    config: { agents: { defaults: { workspace: path.join(base, "workspace") } } },
    runtime: { system: { runCommandWithTimeout: async (argv: string[]) => {
      try { return { code: 0, ...await run(argv[0], argv.slice(1), { timeout: 10000 }) }; }
      catch (e: any) { return { code: e.code, stdout: e.stdout, stderr: e.stderr }; }
    } } },
  };
});
afterEach(async () => { await fs.rm(base, { recursive: true, force: true }); });

describe("guarded Recipes and shared Python transitions", () => {
  test.each(["dev", "dev-2", "devops"])("queues %s without activation; explicit take and QA preserve owner", async (owner) => {
    await ticket("backlog", "0001", "lead");
    await handleAssign(api, { teamId, ticket: "1", owner });
    expect(await fs.readFile(ticketPath("backlog", "0001"), "utf8")).toContain("Owner: " + owner);
    await handleTake(api, { teamId, ticket: "0001", owner });
    expect(await fs.readFile(ticketPath("in-progress", "0001"), "utf8")).toContain("Actionability: active");
    await handleHandoff(api, { teamId, ticket: "0001" });
    await handleAssign(api, { teamId, ticket: "0001", owner: "lead" });
    const text = await fs.readFile(ticketPath("testing", "0001"), "utf8");
    expect(text).toContain("Implementation Owner: " + owner);
    expect(text).toContain("Owner: lead");
    expect(text).toContain("Status: testing");
  });
  test("dispatch queues dev-2 with canonical backlog status", async () => {
    await handleDispatch(api, { teamId, requestText: "fixture task", owner: "dev-2" });
    const files = await fs.readdir(path.join(teamDir, "work/backlog"));
    expect(files).toHaveLength(1);
    expect(await fs.readFile(path.join(teamDir, "work/backlog", files[0]), "utf8")).toContain("Status: backlog");
    expect(await fs.readdir(path.join(teamDir, "work/in-progress"))).toHaveLength(0);
  });
  test("move activates queued work and hands it to QA", async () => {
    await ticket("backlog", "0001", "dev-2");
    await handleMoveTicket(api, { teamId, ticket: "0001", to: "in-progress" });
    await expect(handleMoveTicket(api, { teamId, ticket: "0001", to: "testing" })).rejects.toThrow("invalid for lane");
    await handleHandoff(api, { teamId, ticket: "0001" });
    expect(await fs.readFile(ticketPath("testing", "0001"), "utf8")).toContain("Implementation Owner: dev-2");
  });
  test("active WIP blocks activation, blocked->active, and owner reassignment", async () => {
    await ticket("in-progress", "0001", "dev");
    await ticket("backlog", "0002", "dev");
    await expect(handleTake(api, { teamId, ticket: "0002" })).rejects.toThrow("WIP limit");
    const blocked = await command(["--ticket", "0002", "--to-lane", "in-progress", "--owner", "dev", "--actionability", "blocked"]);
    expect(blocked.code, blocked.stderr).toBe(0);
    await expect(handleMoveTicket(api, { teamId, ticket: "0002", to: "in-progress" })).rejects.toThrow("WIP limit");
    await expect(handleTake(api, { teamId, ticket: "0002" })).rejects.toThrow("WIP limit");
    const activate = await command(["--ticket", "0002", "--to-lane", "in-progress", "--owner", "dev", "--actionability", "active"]);
    expect(activate.code).not.toBe(0);
    await ticket("in-progress", "0003", "dev-2");
    await expect(handleAssign(api, { teamId, ticket: "0003", owner: "dev" })).rejects.toThrow("WIP limit");
    expect(await fs.readFile(ticketPath("in-progress", "0003"), "utf8")).toContain("Owner: dev-2");
    await ticket("in-progress", "0004", "devops");
    await handleAssign(api, { teamId, ticket: "0002", owner: "devops" });
    expect(await fs.readFile(ticketPath("in-progress", "0002"), "utf8")).toContain("Actionability: blocked");
  });
  test.each(["blocked", "date-gated", "waiting"])("%s existing work does not consume active WIP", async (state) => {
    await ticket("in-progress", "0001", "dev", "Actionability: " + state + "\n");
    await ticket("backlog", "0002", "dev");
    await handleTake(api, { teamId, ticket: "0002" });
  });
  test("owner reassignment updates Implementation Owner before QA", async () => {
    await ticket("in-progress", "0001", "dev", "Implementation Owner: dev\n");
    await handleAssign(api, { teamId, ticket: "0001", owner: "dev-2" });
    await handleHandoff(api, { teamId, ticket: "0001" });
    expect(await fs.readFile(ticketPath("testing", "0001"), "utf8")).toContain("Implementation Owner: dev-2");
  });
  test("Done fails closed despite completed/yes or missing helper", async () => {
    await ticket("testing", "0001", "lead");
    for (const dryRun of [false, true]) {
      await expect(handleMoveTicket(api, { teamId, ticket: "0001", to: "done", completed: true, dryRun, yes: true } as any)).rejects.toThrow("synchronizer-owned");
    }
    await fs.unlink(path.join(teamDir, "scripts/ticket-transition.py"));
    await expect(handleMoveTicket(api, { teamId, ticket: "0001", to: "done" })).rejects.toThrow("synchronizer-owned");
    await expect(handleAssign(api, { teamId, ticket: "0001", owner: "test" })).rejects.toThrow("requires scripts/ticket-transition.py");
    expect(await fs.readFile(ticketPath("testing", "0001"), "utf8")).toContain("Owner: lead");
  });
  test("helper-only boards are guarded; library without runtime cannot bypass", async () => {
    await fs.unlink(path.join(teamDir, "shared-context/ticket-flow.json"));
    await ticket("backlog", "0001", "dev");
    await expect(takeTicket({ teamDir, ticket: "0001", overwriteAssignment: false })).rejects.toThrow("requires the OpenClaw command runtime");
  });
  test("dry run validates WIP without writing ticket", async () => {
    await ticket("backlog", "0001", "dev");
    await handleTake(api, { teamId, ticket: "0001", dryRun: true });
    expect(await fs.readFile(ticketPath("backlog", "0001"), "utf8")).toContain("Status: backlog");
    await ticket("in-progress", "0002", "dev");
    await expect(handleTake(api, { teamId, ticket: "0001", dryRun: true })).rejects.toThrow("WIP limit");
  });
  test("concurrent activations serialize under the shared board lock", async () => {
    await ticket("backlog", "0001", "dev");
    await ticket("backlog", "0002", "dev");
    const results = await Promise.allSettled(["0001", "0002"].map(ticket => handleTake(api, { teamId, ticket })));
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(await fs.readdir(path.join(teamDir, "work/in-progress"))).toHaveLength(1);
  });
  test("duplicate IDs in separate lanes fail without selecting first match", async () => {
    await ticket("backlog", "0001", "dev");
    await ticket("testing", "0001", "test");
    await expect(handleTake(api, { teamId, ticket: "0001" })).rejects.toThrow("exactly one canonical ticket");
  });
  test("expectedRevision is checked under the board lock before mutation", async () => {
    await ticket("backlog", "0001", "dev");
    const content = await fs.readFile(ticketPath("backlog", "0001"), "utf8");
    const revision = createHash("sha256").update(content).digest("hex");
    const opts = { api, teamDir, ticket: "0001", operation: "assign" as const, owner: "dev-2" };
    await expect(guardedTicketTransition({ ...opts, expectedRevision: "0".repeat(64) })).rejects.toThrow("CONFLICT:");
    expect(await fs.readFile(ticketPath("backlog", "0001"), "utf8")).toBe(content);
    await guardedTicketTransition({ ...opts, expectedRevision: revision });
    await expect(guardedTicketTransition({ ...opts, expectedRevision: revision })).rejects.toThrow("CONFLICT:");
  });
  test("service can call canonical transition while holding the existing physical lock", async () => {
    await ticket("backlog", "0001", "dev");
    const script = [
      "import sys, pathlib, importlib.util, fcntl, hashlib, json",
      "sys.dont_write_bytecode=True",
      "root=pathlib.Path(sys.argv[1])",
      "sys.path.insert(0,str(root/'scripts'))",
      "spec=importlib.util.spec_from_file_location('transition',root/'scripts/ticket-transition.py')",
      "module=importlib.util.module_from_spec(spec); spec.loader.exec_module(module)",
      "content=(root/'work/backlog/0001-fixture.md').read_text()",
      "with (root/'shared-context/.ticket-board.lock').open('a+') as lock:",
      " fcntl.flock(lock.fileno(),fcntl.LOCK_EX)",
      " result=module.transition_locked(root,ticket='0001',operation='move',to_lane='in-progress',owner='dev',expected_revision=hashlib.sha256(content.encode()).hexdigest())",
      " print(json.dumps(result))",
    ].join("\n");
    const { stdout } = await run("python3", ["-c", script, teamDir], { timeout: 3000 });
    expect(JSON.parse(stdout).contract).toBe("ticket-transition-v1");
    expect(await fs.readFile(ticketPath("in-progress", "0001"), "utf8")).toContain("Actionability: active");
    await expect(fs.stat(path.join(teamDir, ".ticket-board.lock"))).rejects.toThrow();
    expect(await fs.stat(path.join(teamDir, "shared-context/.ticket-board.lock"))).toBeTruthy();
  });
  test.each(["wrong-contract", "wrong-operation", "wrong-revision"])("rejects %s helper receipts", async (kind) => {
    await ticket("backlog", "0001", "dev");
    const content = "fixture";
    const payload = { contract: "ticket-transition-v1", operation: "assign", from: "a", to: "a", content,
      revision: createHash("sha256").update(content).digest("hex") };
    if (kind === "wrong-contract") payload.contract = "old";
    if (kind === "wrong-operation") payload.operation = "move";
    if (kind === "wrong-revision") payload.revision = "0".repeat(64);
    api.runtime.system.runCommandWithTimeout = async (argv: string[]) => ({ code: 0, stdout: JSON.stringify(argv.includes("--reconcile") ? { contract: "ticket-transition-recovery-v1", recovered: false } : payload) });
    await expect(handleAssign(api, { teamId, ticket: "0001", owner: "dev-2" })).rejects.toThrow("Invalid guarded ticket transition response");
  });
  test("exact paths cannot bypass duplicate IDs, symlinks, or traversal", async () => {
    await ticket("backlog", "0001", "dev");
    await ticket("testing", "0001", "test");
    const target = ticketPath("backlog", "0001");
    const args = ["--ticket", target, "--operation", "assign", "--owner", "dev-2"];
    expect((await command(args)).stderr).toContain("exactly one canonical ticket");
    await fs.unlink(ticketPath("testing", "0001"));
    await fs.rename(target, path.join(base, "original.md"));
    await fs.symlink(path.join(base, "original.md"), target);
    expect((await command(args)).stderr).toContain("must not contain symlinks");
    await fs.unlink(target);
    await fs.rename(path.join(base, "original.md"), target);
    args[1] = path.join(teamDir, "work/backlog") + "/../backlog/0001-fixture.md";
    expect((await command(args)).stderr).toContain("must not contain traversal");
  });
  test("revision compares actual UTF8 bytes including CRLF", async () => {
    const content = "# Fixture\r\nOwner: dev\r\nStatus: backlog\r\n";
    await fs.writeFile(ticketPath("backlog", "0001"), content);
    const revision = createHash("sha256").update(content).digest("hex");
    await guardedTicketTransition({ api, teamDir, ticket: "0001", operation: "assign", owner: "dev-2", expectedRevision: revision });
  });
  test("symlinked lock fails closed instead of acquiring a different physical lock", async () => {
    await ticket("backlog", "0001", "dev");
    const otherLock = path.join(base, "other.lock");
    await fs.writeFile(otherLock, "");
    await fs.symlink(otherLock, path.join(teamDir, "shared-context/.ticket-board.lock"));
    await expect(handleTake(api, { teamId, ticket: "0001" })).rejects.toThrow("lock must not use symlinks");
  });
});


describe("unassigned backlog metadata", () => {
  test.each(["Owner:\n", "Owner: \t\n", "", "Owner:\r\n"])("service-accepted %j owner can be assigned without consuming Status", async (ownerLine) => {
    const relative = "work/backlog/0001-fixture.md";
    const request = (req: Record<string, unknown>) => handleTicketService(api, {
      teamId, contract: "ticket-mutation-v1", requestJson: JSON.stringify(req),
    });
    const original = "# Intake\n" + ownerLine + "Status: backlog\n\n## Scope\nPreserve this body.\n";
    const created = await request({ operation: "create", path: relative, content: original, expectedRevision: null });
    const assigned = await request({ operation: "assign", path: relative, owner: "dev-2", expectedRevision: created.revision });
    expect(assigned.path).toBe(relative);
    expect(assigned.content.match(/^Owner: dev-2\r?$/gm)).toHaveLength(1);
    expect(assigned.content.match(/^Status: backlog$/gm)).toHaveLength(1);
    expect(assigned.content).toContain("## Scope\nPreserve this body.\n");
    const active = await request({ operation: "move", path: relative, to: "in-progress", expectedRevision: assigned.revision });
    expect(active.content).toContain("Implementation Owner: dev-2");
  });
  test.each(["Owner: lead", "Status: backlog", "Implementation Owner: dev\nImplementation Owner: dev-2", "Actionability: waiting\nActionability: active"])("duplicate %s fails closed without mutation", async (duplicate) => {
    await ticket("backlog", "0001", "dev", duplicate + "\n");
    const before = await fs.readFile(ticketPath("backlog", "0001"), "utf8");
    await expect(handleAssign(api, { teamId, ticket: "0001", owner: "dev-2" })).rejects.toThrow("Duplicate ticket field");
    expect(await fs.readFile(ticketPath("backlog", "0001"), "utf8")).toBe(before);
  });
  test("missing owner outside backlog fails closed", async () => {
    await fs.writeFile(ticketPath("testing", "0001"), "Status: testing\n");
    await expect(handleAssign(api, { teamId, ticket: "0001", owner: "lead" })).rejects.toThrow("Owner");
    expect(await fs.readFile(ticketPath("testing", "0001"), "utf8")).toBe("Status: testing\n");
  });
});


test("duplicate metadata injected by a transition comment fails before journaling", async () => {
  await ticket("backlog", "0001", "dev");
  const before = await fs.readFile(ticketPath("backlog", "0001"), "utf8");
  const result = await command(["--ticket", "0001", "--operation", "assign", "--owner", "dev-2", "--comment", "note\nOwner: lead"]);
  expect(result.stderr).toContain("Duplicate ticket field");
  expect(await fs.readFile(ticketPath("backlog", "0001"), "utf8")).toBe(before);
  await expect(fs.stat(path.join(teamDir, "shared-context/.ticket-transition-journal.json"))).rejects.toThrow();
});

test("duplicate metadata in an existing WIP ticket cannot silently free capacity", async () => {
  await ticket("in-progress", "0001", "dev", "Owner: dev-2\n");
  await ticket("backlog", "0002", "dev");
  await expect(handleTake(api, { teamId, ticket: "0002" })).rejects.toThrow("Duplicate ticket field");
  expect(await fs.readFile(ticketPath("backlog", "0002"), "utf8")).toContain("Status: backlog");
});
