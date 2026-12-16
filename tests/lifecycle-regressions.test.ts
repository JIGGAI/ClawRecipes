import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { handleScaffold } from "../src/handlers/scaffold";
import { handleScaffoldTeam, handleRemoveTeam } from "../src/handlers/team";
import { reconcileRecipeCronJobs } from "../src/handlers/cron";
import { findAgentsToRemove, planCronJobRemovals, loadCronJobsViaCli } from "../src/lib/remove-team";
import { writeOpenClawConfig } from "../src/lib/recipes-config";

vi.mock("../src/lib/kitchen-manifest", () => ({ scheduleManifestRegeneration: vi.fn() }));
let base: string;
beforeEach(async () => { base = await fs.mkdtemp(path.join(os.tmpdir(), "lifecycle-")); });
afterEach(async () => { await fs.rm(base, { recursive: true, force: true }); });
function fixture(mode = "off") {
  const config = { agents: { defaults: { workspace: path.join(base, "workspace") }, entries: { "qa-lead": {} } }, plugins: { entries: { recipes: { config: { cronInstallation: mode } } } } };
  const runCommandWithTimeout = vi.fn().mockResolvedValue({ code: 0, stdout: '{"id":"created","jobs":[]}', stderr: "" });
  const replaceConfigFile = vi.fn(async ({ nextConfig }) => { Object.assign(config, nextConfig); });
  return { config, runtime: { config: { current: () => config, replaceConfigFile }, system: { runCommandWithTimeout } } } as any;
}
async function recipe(kind: string) {
  const dir = path.join(base, "workspace", "recipes");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "fixture.md"), `---
id: fixture
kind: ${kind}
name: Fixture
agents: [{ role: lead }]
templates: { soul: Fixture, lead.soul: Fixture }
files: [{ path: SOUL.md, template: soul }]
cronJobs:
  - id: tick
    schedule: '0 9 * * *'
    message: hi
---
`);
}
for (const kind of ["agent", "team"]) {
  const scaffold = (api: any, extra: any = {}) => kind === "agent"
    ? handleScaffold(api, { recipeId: "fixture", agentId: "qa", ...extra })
    : handleScaffoldTeam(api, { recipeId: "fixture", teamId: "qa", ...extra });
  test(kind + " rejects invalid override before writes", async () => {
    await expect(scaffold(fixture(), { cronInstallation: "invalid" })).rejects.toThrow("--cron-installation");
    expect(await fs.readdir(base)).toEqual([]);
  });
  test(kind + " scoped off overrides on without config mutation", async () => {
    await recipe(kind); const api = fixture("on");
    const result = await scaffold(api, { cronInstallation: "off" });
    expect(result.ok).toBe(true);
    expect(api.runtime.system.runCommandWithTimeout).not.toHaveBeenCalled();
    expect(api.config.plugins.entries.recipes.config.cronInstallation).toBe("on");
    expect(api.runtime.config.replaceConfigFile).not.toHaveBeenCalled();
  });
  test(kind + " omitted override honors configured off", async () => {
    await recipe(kind); const api = fixture(); await scaffold(api);
    expect(api.runtime.system.runCommandWithTimeout).not.toHaveBeenCalled();
  });
  test(kind + " scoped on overrides off", async () => {
    await recipe(kind); const api = fixture(); await scaffold(api, { cronInstallation: "on" });
    expect(api.runtime.system.runCommandWithTimeout).toHaveBeenCalled();
    expect(api.config.plugins.entries.recipes.config.cronInstallation).toBe("off");
  });
}
test("removal keeps workspace, provenance and config on cron failure, then retry succeeds", async () => {
  const api = fixture(); api.config.agents.entries = { "development-team-lead": {} }; const teamDir = path.join(base, "workspace-development-team");
  await fs.mkdir(path.join(teamDir, "notes"), { recursive: true });
  const mapping = path.join(teamDir, "notes", "cron-jobs.json");
  await fs.writeFile(mapping, JSON.stringify({ entries: { tick: { installedCronId: "job" } } }));
  let fail = true;
  api.runtime.system.runCommandWithTimeout.mockImplementation(async (argv: string[]) => argv[2] === "list"
    ? { code: 0, stdout: JSON.stringify({ jobs: [{ id: "job" }] }), stderr: "" }
    : { code: fail ? 1 : 0, stdout: "{}", stderr: fail ? "offline" : "" });
  const result = await handleRemoveTeam(api, { teamId: "development-team", yes: true });
  expect(result.ok).toBe(false);
  expect(api.runtime.config.replaceConfigFile).not.toHaveBeenCalled();
  await fs.access(mapping);
  fail = false;
  expect((await handleRemoveTeam(api, { teamId: "development-team", yes: true })).ok).toBe(true);
  expect(api.config.agents.entries).toEqual({});
  await expect(fs.access(teamDir)).rejects.toThrow();
});
test("config write failure retains removal recovery metadata", async () => {
  const api = fixture(); api.config.agents.entries = { "development-team-lead": {} }; const teamDir = path.join(base, "workspace-development-team");
  await fs.mkdir(teamDir);
  api.runtime.config.replaceConfigFile.mockRejectedValue(new Error("write failed"));
  await expect(handleRemoveTeam(api, { teamId: "development-team", yes: true })).rejects.toThrow("write failed");
  await fs.access(teamDir);
});
test("current entries shape is removed and team stamps require exact tokens", () => {
  expect(findAgentsToRemove({ agents: { entries: { "qa-lead": {}, main: {} } } }, "qa")).toEqual(["qa-lead"]);
  expect(planCronJobRemovals([{ id: "other", payload: { message: "recipes.teamId=qa-other" } }], "qa").exact).toEqual([]);
});
test("missing cron inventory and missing config writer fail closed", async () => {
  const api = fixture(); api.runtime.system.runCommandWithTimeout.mockResolvedValue({ code: 0, stdout: "{}", stderr: "" });
  await expect(loadCronJobsViaCli(api)).rejects.toThrow("missing jobs array");
  delete api.runtime.config.replaceConfigFile;
  await expect(writeOpenClawConfig(api, {})).rejects.toThrow("Config writer unavailable");
});
test("partial cron create is checkpointed before a later job fails", async () => {
  const api = fixture(); let calls = 0;
  api.runtime.system.runCommandWithTimeout.mockImplementation(async () => ++calls === 1
    ? { code: 0, stdout: '{"id":"first"}', stderr: "" }
    : { code: 1, stdout: "", stderr: "failed second" });
  await expect(reconcileRecipeCronJobs({ api, recipe: { id: "fixture", kind: "agent", cronJobs: [
    { id: "one", schedule: "0 9 * * *", message: "one" }, { id: "two", schedule: "0 9 * * *", message: "two" },
  ] } as any, scope: { kind: "agent", agentId: "qa", recipeId: "fixture", stateDir: base }, cronInstallation: "on" })).rejects.toThrow("failed second");
  const state = JSON.parse(await fs.readFile(path.join(base, "notes", "cron-jobs.json"), "utf8"));
  expect(Object.values(state.entries)).toContainEqual(expect.objectContaining({ installedCronId: "first" }));
});

test("retry reuses a checkpointed cron instead of duplicating the first job", async () => {
  const api = fixture(); let failSecond = true; const installed = new Set<string>(); let adds = 0;
  api.runtime.system.runCommandWithTimeout.mockImplementation(async (argv: string[]) => {
    if (argv[2] === "list") return { code: 0, stdout: JSON.stringify({ jobs: [...installed].map(id => ({ id, enabled: true })) }), stderr: "" };
    if (argv[2] === "add") {
      adds++;
      if (installed.size === 1 && failSecond) return { code: 1, stdout: "", stderr: "failed second" };
      const id = installed.size ? "second" : "first"; installed.add(id);
      return { code: 0, stdout: JSON.stringify({ id }), stderr: "" };
    }
    return { code: 0, stdout: "{}", stderr: "" };
  });
  const options = { api, recipe: { id: "fixture", kind: "agent", cronJobs: [
    { id: "one", schedule: "0 9 * * *", message: "one" }, { id: "two", schedule: "0 9 * * *", message: "two" },
  ] } as any, scope: { kind: "agent" as const, agentId: "qa", recipeId: "fixture", stateDir: base }, cronInstallation: "on" as const };
  await expect(reconcileRecipeCronJobs(options)).rejects.toThrow("failed second");
  failSecond = false;
  expect((await reconcileRecipeCronJobs(options)).ok).toBe(true);
  expect(adds).toBe(3); // first success, second failure, second success; never a second first job
  expect(installed).toEqual(new Set(["first", "second"]));
});
