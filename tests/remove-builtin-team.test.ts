import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { handleRemoveTeam, handleScaffoldTeam } from "../src/handlers/team";
import { buildRemoveTeamPlan, executeRemoveTeamPlan } from "../src/lib/remove-team";
import { promptYesNo } from "../src/lib/prompt";

vi.mock("../src/lib/kitchen-manifest", () => ({ scheduleManifestRegeneration: vi.fn() }));
vi.mock("../src/lib/prompt", () => ({ promptYesNo: vi.fn() }));
let base: string;
beforeEach(async () => { base = await fs.mkdtemp(path.join(os.tmpdir(), "remove-builtin-team-")); });
afterEach(async () => { vi.restoreAllMocks(); await fs.rm(base, { recursive: true, force: true }); });

async function fixture(teamId = "development-team") {
  const workspace = path.join(base, "workspace");
  const teamDir = path.join(base, "workspace-" + teamId);
  const recipeDir = path.join(workspace, "recipes");
  await fs.mkdir(recipeDir, { recursive: true });
  // Scaffold a real instance with a builtin name, using an isolated workspace recipe.
  await fs.writeFile(path.join(recipeDir, "fixture.md"),
    `---
id: fixture
kind: team
name: Fixture
agents: [{ role: lead }]
templates: { lead.soul: Fixture }
files: [{ path: SOUL.md, template: soul }]
---
`);
  const config = { agents: { defaults: { workspace }, entries: { main: {}, "other-lead": {}, "development-teammate-lead": {} } }, plugins: { entries: { recipes: { config: { cronInstallation: "off" } } } } };
  const runCommandWithTimeout = vi.fn().mockResolvedValue({ code: 0, stdout: '{"jobs":[]}', stderr: "" });
  const replaceConfigFile = vi.fn(async ({ nextConfig }) => { Object.assign(config, nextConfig); });
  const api = { config, runtime: { config: { current: () => config, replaceConfigFile }, system: { runCommandWithTimeout } } } as any;
  expect((await handleScaffoldTeam(api, { recipeId: "fixture", teamId, applyConfig: true, cronInstallation: "off" })).ok).toBe(true);
  replaceConfigFile.mockClear();
  const mapping = path.join(teamDir, "notes", "cron-jobs.json");
  await fs.writeFile(mapping, JSON.stringify({ entries: { tick: { installedCronId: "owned-provenance" }, old: { installedCronId: "orphaned", orphaned: true } } }));
  const jobs = [
    { id: "owned-provenance" },
    { id: "owned-stamp", payload: { message: "recipes.teamId=" + teamId } },
    { id: "ambiguous", name: teamId + " documentation" },
    { id: "other-team", payload: { message: "recipes.teamId=" + teamId + "-other" } },
    { id: "orphaned" },
    { id: "unrelated" },
  ];
  const remaining = new Set(jobs.map(j => j.id));
  runCommandWithTimeout.mockImplementation(async (argv: string[]) => {
    if (argv[2] === "list") return { code: 0, stdout: JSON.stringify({ jobs: jobs.filter(j => remaining.has(j.id)) }), stderr: "" };
    if (argv[2] === "rm") { remaining.delete(argv[3]); return { code: 0, stdout: "{}", stderr: "" }; }
    throw new Error("Unexpected command: " + argv.join(" "));
  });
  return { api, teamDir, mapping, remaining, workspace, runCommandWithTimeout, replaceConfigFile };
}

async function snapshot(dir: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const name = path.join(dir, entry.name);
    if (entry.isDirectory()) Object.assign(result, await snapshot(name));
    else result[name] = (await fs.readFile(name)).toString("base64");
  }
  return result;
}

test.each(["development-team", "customer-support-team"])("plans and removes builtin-named %s instance only", async (teamId) => {
  const { api, teamDir, remaining, workspace, runCommandWithTimeout, replaceConfigFile } = await fixture(teamId);
  const bundledDir = path.resolve("recipes", "default");
  const bundledBefore = await snapshot(bundledDir);
  const mainBefore = await snapshot(workspace); // Includes generated workspace recipe; not a deletion target.
  const unrelated = path.join(base, "workspace-other");
  await fs.mkdir(unrelated); await fs.writeFile(path.join(unrelated, "keep"), "safe");
  const configBefore = structuredClone(api.config);
  const planned = await handleRemoveTeam(api, { teamId, plan: true });
  expect(planned.ok).toBe(true);
  expect(planned.plan?.agentsToRemove).toEqual([teamId + "-lead"]);
  expect(planned.plan?.cronJobsExact.map(j => j.id)).toEqual(["owned-provenance", "owned-stamp"]);
  expect(replaceConfigFile).not.toHaveBeenCalled();
  expect(api.config).toEqual(configBefore);
  expect(runCommandWithTimeout.mock.calls.map(call => call[0][2])).toEqual(["list"]);
  await fs.access(teamDir);

  const removed = await handleRemoveTeam(api, { teamId, yes: true });
  expect(removed.ok).toBe(true);
  expect(removed.result?.removed).toEqual({ workspaceDir: "deleted", agentsRemoved: 1, cronJobsRemoved: 2 });
  expect(api.config.agents.entries).toEqual({ main: expect.any(Object), "other-lead": {}, "development-teammate-lead": {} });
  expect(api.config.plugins).toEqual(configBefore.plugins);
  expect(remaining).toEqual(new Set(["ambiguous", "other-team", "orphaned", "unrelated"]));
  expect(await snapshot(bundledDir)).toEqual(bundledBefore);
  expect(await snapshot(workspace)).toEqual(mainBefore);
  expect(await fs.readFile(path.join(unrelated, "keep"), "utf8")).toBe("safe");
  await expect(fs.access(teamDir)).rejects.toThrow();
});

test.each([false, true])("confirmation refusal preserves development-team (TTY=%s)", async (tty) => {
  const { api, teamDir, remaining, replaceConfigFile, runCommandWithTimeout } = await fixture();
  const original = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { configurable: true, get: () => tty });
  vi.mocked(promptYesNo).mockResolvedValue(false);
  let result;
  try { result = await handleRemoveTeam(api, { teamId: "development-team" }); }
  finally {
    if (original) Object.defineProperty(process.stdin, "isTTY", original);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
  }
  expect(result).toMatchObject({ ok: false, aborted: tty ? "user-declined" : "non-interactive" });
  expect(replaceConfigFile).not.toHaveBeenCalled();
  expect(runCommandWithTimeout.mock.calls.map(call => call[0][2])).toEqual(["list"]);
  expect(remaining.size).toBe(6);
  await fs.access(teamDir);
});

test.each(["main", "MAIN", " Main ", "\tMaIn\n"])("execution independently refuses protected %j", async (teamId) => {
  const { api, teamDir } = await fixture();
  const cfgObj = structuredClone(api.config);
  const cronStore = { version: 1, jobs: [] };
  const plan = await buildRemoveTeamPlan({ teamId: "development-team", workspaceRoot: path.join(base, "workspace"), openclawConfigPath: "test", cronJobsPath: "test", cfgObj, cronStore });
  await expect(executeRemoveTeamPlan({ plan: { ...plan, teamId }, cfgObj, cronStore })).rejects.toThrow(/protected team/i);
  expect(cfgObj).toEqual(api.config);
  await fs.access(teamDir);
});
