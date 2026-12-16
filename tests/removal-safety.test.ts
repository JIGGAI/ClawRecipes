import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { handleRemoveTeam } from "../src/handlers/team";
import { buildRemoveTeamPlan, executeRemoveTeamPlan } from "../src/lib/remove-team";
vi.mock("../src/lib/kitchen-manifest", () => ({ scheduleManifestRegeneration: vi.fn() }));
let base: string;
beforeEach(async () => { base = await fs.mkdtemp(path.join(os.tmpdir(), "removal-safety-")); });
afterEach(async () => { vi.restoreAllMocks(); await fs.rm(base, { recursive: true, force: true }); });
function fixture() {
  const config = { agents: { defaults: { workspace: path.join(base, "workspace") }, entries: { "development-team-lead": {} } } };
  return { config, runtime: { config: { current: () => config, replaceConfigFile: vi.fn() }, system: {
    runCommandWithTimeout: vi.fn().mockResolvedValue({ code: 0, stdout: '{"jobs":[]}', stderr: "" }),
  } } } as any;
}
const invalid = ["x/../../victim", "../victim", "x\\..\\victim", "--help", "", "main", "MAIN", " Main ", "\tMaIn\n", "development-team/../../victim"];
test.each(invalid)("rejects %s before commands or filesystem changes", async (teamId) => {
  const api = fixture();
  const victim = path.join(base, "victim"); await fs.mkdir(victim);
  await fs.writeFile(path.join(victim, "recovery"), "safe");
  await expect(handleRemoveTeam(api, { teamId, yes: true })).rejects.toThrow();
  expect(api.runtime.system.runCommandWithTimeout).not.toHaveBeenCalled();
  expect(api.runtime.config.replaceConfigFile).not.toHaveBeenCalled();
  expect(await fs.readFile(path.join(victim, "recovery"), "utf8")).toBe("safe");
});
test.each(["team", "ancestor", "notes", "mapping", "dangling"])("rejects %s symlink without following it", async (kind) => {
  const api = fixture(); const outside = path.join(base, "outside");
  await fs.mkdir(outside); await fs.writeFile(path.join(outside, "recovery"), "safe");
  const team = path.join(base, "workspace-development-team");
  if (kind === "team" || kind === "dangling") await fs.symlink(kind === "team" ? outside : path.join(base, "missing"), team);
  else if (kind === "ancestor") {
    const alias = path.join(base, "alias"); await fs.symlink(outside, alias);
    api.config.agents.defaults.workspace = path.join(alias, "workspace");
  } else {
    await fs.mkdir(team);
    if (kind === "notes") await fs.symlink(outside, path.join(team, "notes"));
    else { await fs.mkdir(path.join(team, "notes")); await fs.symlink(path.join(outside, "recovery"), path.join(team, "notes", "cron-jobs.json")); }
  }
  await expect(handleRemoveTeam(api, { teamId: "development-team", yes: true })).rejects.toThrow(/unsafe/i);
  expect(api.runtime.system.runCommandWithTimeout).not.toHaveBeenCalled();
  expect(api.runtime.config.replaceConfigFile).not.toHaveBeenCalled();
  expect(await fs.readFile(path.join(outside, "recovery"), "utf8")).toBe("safe");
});
test.each(["broken", "null", "[]", "{}", '{"entries":[]}', '{"entries":{"x":null}}', '{"entries":{"x":{}}}', '{"entries":{"x":{"installedCronId":12}}}', '{"entries":{"x":{"orphaned":"yes"}}}'])("preserves malformed provenance: %s", async (content) => {
  const api = fixture(); const notes = path.join(base, "workspace-development-team", "notes");
  await fs.mkdir(notes, { recursive: true }); const mapping = path.join(notes, "cron-jobs.json"); await fs.writeFile(mapping, content);
  await expect(handleRemoveTeam(api, { teamId: "development-team", yes: true })).rejects.toThrow(/repair provenance/);
  expect(api.runtime.system.runCommandWithTimeout).not.toHaveBeenCalled();
  expect(api.runtime.config.replaceConfigFile).not.toHaveBeenCalled();
  expect(await fs.readFile(mapping, "utf8")).toBe(content);
});
test("unreadable provenance fails closed and can be repaired", async () => {
  const api = fixture(); const mapping = path.join(base, "workspace-development-team", "notes", "cron-jobs.json");
  await fs.mkdir(mapping, { recursive: true }); // actual EISDIR, even under root
  await expect(handleRemoveTeam(api, { teamId: "development-team", yes: true })).rejects.toThrow(/repair provenance/);
  expect(api.runtime.system.runCommandWithTimeout).not.toHaveBeenCalled();
  expect(api.runtime.config.replaceConfigFile).not.toHaveBeenCalled();
  await fs.rmdir(mapping); await fs.writeFile(mapping, '{"entries":{}}');
  expect((await handleRemoveTeam(api, { teamId: "development-team", yes: true })).ok).toBe(true);
});
test("execution revalidates containment and rejects swapped symlinks", async () => {
  const workspaceRoot = path.join(base, "workspace"); const cfgObj = { agents: { list: [{ id: "development-team-lead" }] } };
  const cronStore = { version: 1, jobs: [] }; const persistConfig = vi.fn();
  const plan = await buildRemoveTeamPlan({ teamId: "development-team", workspaceRoot, cfgObj, cronStore, openclawConfigPath: "test", cronJobsPath: "test" });
  const victim = path.join(base, "victim"); await fs.mkdir(victim); await fs.writeFile(path.join(victim, "recovery"), "safe");
  await expect(executeRemoveTeamPlan({ plan: { ...plan, workspaceDir: victim }, cfgObj, cronStore, persistConfig })).rejects.toThrow(/containment/);
  await fs.symlink(victim, plan.workspaceDir);
  await expect(executeRemoveTeamPlan({ plan, cfgObj, cronStore, persistConfig })).rejects.toThrow(/Unsafe/);
  expect(persistConfig).not.toHaveBeenCalled(); expect(cfgObj.agents.list).toHaveLength(1);
  expect(await fs.readFile(path.join(victim, "recovery"), "utf8")).toBe("safe");
});
