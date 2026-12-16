import fs from "node:fs/promises";
import path from "node:path";

import { readAgents, writeAgents, type AgentsConfigMutable } from "./agents-shape";

export type CronJob = {
  id: string;
  name?: string;
  enabled?: boolean;
  schedule?: Record<string, unknown>;
  payload?: { kind?: string; message?: string };
  delivery?: Record<string, unknown>;
  agentId?: string;
};

export type CronStore = {
  version: number;
  jobs: CronJob[];
};

export type RemoveTeamPlan = {
  teamId: string;
  workspaceDir: string;
  workspaceRoot?: string;
  openclawConfigPath: string;
  cronJobsPath: string;
  agentsToRemove: string[];
  cronJobsExact: Array<{ id: string; name?: string }>;
  cronJobsAmbiguous: Array<{ id: string; name?: string; reason: string }>;
  notes: string[];
};

export type RemoveTeamResult = {
  ok: true;
  plan: RemoveTeamPlan;
  removed: {
    workspaceDir: "deleted" | "missing";
    agentsRemoved: number;
    cronJobsRemoved: number;
  };
};

export function stampTeamId(teamId: string) {
  return `recipes.teamId=${teamId}`;
}

export function isProtectedTeamId(teamId: string) {
  const t = teamId.trim().toLowerCase();
  // Recipe/template names do not confer protection on scaffolded instances.
  return t === "main";
}

/** Reject IDs before discovery or filesystem access. */
export function validateRemovalTeamId(value: unknown): string {
  if (typeof value !== "string") throw new Error("teamId must be a lowercase alphanumeric slug");
  const teamId = value.trim();
  if (isProtectedTeamId(teamId)) throw new Error("Refusing to remove protected team: " + teamId);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(teamId)) throw new Error("teamId must be a lowercase alphanumeric slug");
  return teamId;
}

/** Team roots must be direct siblings, never symlinks or paths through symlinks. */
export async function validateRemovalWorkspace(workspaceRoot: string, teamId: string, candidate?: string) {
  validateRemovalTeamId(teamId);
  const parent = path.dirname(path.resolve(workspaceRoot));
  const expected = path.join(parent, "workspace-" + teamId);
  if (candidate && path.resolve(candidate) !== expected) throw new Error("Team workspace containment check failed");
  // Reject symlink ancestors (including dangling links) rather than following them.
  let current = path.parse(expected).root;
  for (const part of expected.slice(current.length).split(path.sep)) {
    current = path.join(current, part);
    try {
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("Unsafe team workspace path: " + current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { workspaceDir: expected, exists: false };
      throw error;
    }
  }
  return { workspaceDir: expected, exists: true };
}

/** Only absent provenance is optional; corrupt/inaccessible state must remain recoverable. */
export async function loadRemovalCronProvenance(teamDir: string): Promise<string[]> {
  const mapping = path.join(teamDir, "notes", "cron-jobs.json");
  try {
    for (const target of [path.join(teamDir, "notes"), mapping]) {
      if ((await fs.lstat(target)).isSymbolicLink()) throw new Error("Symlink cron provenance is unsafe");
    }
    const data: unknown = JSON.parse(await fs.readFile(mapping, "utf8"));
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid cron provenance");
    const entries = (data as Record<string, unknown>).entries;
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) throw new Error("Invalid cron provenance entries");
    const ids: string[] = [];
    for (const entry of Object.values(entries)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("Invalid cron provenance entry");
      const { installedCronId, orphaned } = entry as Record<string, unknown>;
      if (orphaned !== undefined && typeof orphaned !== "boolean") throw new Error("Invalid cron provenance orphan flag");
      if (typeof installedCronId !== "string" || !installedCronId.trim()) throw new Error("Invalid cron provenance job ID");
      if (!orphaned) ids.push(installedCronId.trim());
    }
    return ids;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error("Cannot read cron provenance; preserve workspace and repair provenance before retrying: " + String(error));
  }
}

export async function loadCronStore(cronJobsPath: string): Promise<CronStore> {
  const raw = await fs.readFile(cronJobsPath, "utf8");
  const data = JSON.parse(raw) as CronStore;
  if (!data || typeof data !== "object" || !Array.isArray(data.jobs)) {
    throw new Error(`Invalid cron store: ${cronJobsPath}`);
  }
  return data;
}

export async function saveCronStore(cronJobsPath: string, store: CronStore) {
  await fs.writeFile(cronJobsPath, JSON.stringify(store, null, 2) + "\n", "utf8");
}

/**
 * Minimal shape of the OpenClaw plugin API bits we need to reach the cron
 * subsystem. Cron jobs live in the gateway's SQLite state (since 2026.7.x),
 * NOT in the legacy ~/.openclaw/cron/jobs.json file — so we go through the
 * stable `openclaw cron` CLI (same approach as handlers/cron.ts).
 */
type CronCommandApi = {
  runtime: {
    system: {
      runCommandWithTimeout: (
        argv: string[],
        opts?: { timeoutMs?: number },
      ) => Promise<{ code: number; stdout: string; stderr: string }>;
    };
  };
};

/**
 * Loads cron jobs from the live gateway-managed cron subsystem via the CLI.
 * Returns a CronStore so the pure planning helpers can operate unchanged.
 */
export async function loadCronJobsViaCli(api: CronCommandApi): Promise<CronStore> {
  const result = await api.runtime.system.runCommandWithTimeout(
    ["openclaw", "cron", "list", "--all", "--json"],
    { timeoutMs: 30_000 },
  );
  if (result.code !== 0) {
    throw new Error(`openclaw cron list failed (code=${result.code}): ${result.stderr || result.stdout}`);
  }
  const parsed = JSON.parse(result.stdout || "{}") as { jobs?: unknown };
  if (!Array.isArray(parsed.jobs)) throw new Error("Invalid openclaw cron list response: missing jobs array");
  const rows = parsed.jobs as Array<Record<string, unknown>>;
  const jobs: CronJob[] = rows.map((row) => {
    const payload = (row.payload ?? {}) as Record<string, unknown>;
    return {
      id: String(row.id ?? ""),
      ...(row.name != null ? { name: String(row.name) } : {}),
      ...(typeof row.enabled === "boolean" ? { enabled: row.enabled } : {}),
      ...(row.agentId != null ? { agentId: String(row.agentId) } : {}),
      payload: {
        ...(payload.kind != null ? { kind: String(payload.kind) } : {}),
        ...(payload.message != null ? { message: String(payload.message) } : {}),
      },
    };
  });
  return { version: 1, jobs };
}

/** Pure helper: the set of cron ids a plan will delete, honoring includeAmbiguous. */
export function collectRemoveCronIds(plan: RemoveTeamPlan, includeAmbiguous?: boolean): string[] {
  const ids = plan.cronJobsExact.map((j) => j.id);
  if (includeAmbiguous) ids.push(...plan.cronJobsAmbiguous.map((j) => j.id));
  return Array.from(new Set(ids.filter(Boolean)));
}

/**
 * Deletes cron jobs from the live subsystem via `openclaw cron rm <id>`.
 * Continues past individual failures and reports them (never aborts the
 * wider team removal for a single flaky delete).
 */
export async function deleteCronJobsViaCli(
  api: CronCommandApi,
  ids: string[],
): Promise<{ removed: number; failed: Array<{ id: string; reason: string }> }> {
  let removed = 0;
  const failed: Array<{ id: string; reason: string }> = [];
  for (const id of ids) {
    try {
      const result = await api.runtime.system.runCommandWithTimeout(
        ["openclaw", "cron", "rm", id, "--json"],
        { timeoutMs: 30_000 },
      );
      if (result.code !== 0) {
        failed.push({ id, reason: (result.stderr || result.stdout || `exit ${result.code}`).trim() });
        continue;
      }
      removed += 1;
    } catch (err) {
      failed.push({ id, reason: err instanceof Error ? err.message : String(err) });
    }
  }
  return { removed, failed };
}

export async function loadOpenClawConfig(openclawConfigPath: string): Promise<Record<string, unknown>> {
  const raw = await fs.readFile(openclawConfigPath, "utf8");
  // NOTE: openclaw.json is JSON5 in some deployments; but we avoid adding dependency here.
  // The main plugin already depends on json5; callers may parse using that. For remove-team, keep strict JSON.
  return JSON.parse(raw) as Record<string, unknown>;
}

export async function saveOpenClawConfig(openclawConfigPath: string, cfg: Record<string, unknown>) {
  await fs.writeFile(openclawConfigPath, JSON.stringify(cfg, null, 2) + "\n", "utf8");
}

export function findAgentsToRemove(cfgObj: Record<string, unknown>, teamId: string) {
  const list = readAgents(cfgObj as AgentsConfigMutable);
  const prefix = `${teamId}-`;
  return list
    .map((a) => String(a?.id ?? ""))
    .filter((id: string) => id && id.startsWith(prefix));
}

export function planCronJobRemovals(
  jobs: CronJob[],
  teamId: string,
  opts?: { installedCronIds?: string[] | null }
) {
  const stamp = stampTeamId(teamId);
  const exact: Array<{ id: string; name?: string }> = [];
  const ambiguous: Array<{ id: string; name?: string; reason: string }> = [];

  const installed = new Set((opts?.installedCronIds ?? []).map((s) => String(s).trim()).filter(Boolean));

  for (const j of jobs) {
    const msg = String(j?.payload?.message ?? "");
    const name = String(j?.name ?? "");

    // Exact (preferred): installedCronIds from the team provenance file.
    if (installed.has(String(j.id))) {
      exact.push({ id: j.id, name: j.name });
      continue;
    }

    // Fallback exact: message contains the stamp.
    if (msg.split(/\s+/).includes(stamp)) {
      exact.push({ id: j.id, name: j.name });
      continue;
    }

    // Ambiguous: name/message mentions teamId (helpful for manual review).
    if (name.includes(teamId) || msg.includes(teamId)) {
      ambiguous.push({ id: j.id, name: j.name, reason: "mentions-teamId" });
    }
  }

  return { exact, ambiguous };
}

export async function buildRemoveTeamPlan(opts: {
  teamId: string;
  workspaceRoot: string; // e.g. ~/.openclaw/workspace
  openclawConfigPath: string; // e.g. ~/.openclaw/openclaw.json
  cronJobsPath: string; // e.g. ~/.openclaw/cron/jobs.json
  cfgObj: Record<string, unknown>;
  cronStore?: CronStore | null;
  installedCronIds?: string[] | null;
}) {
  const teamId = validateRemovalTeamId(opts.teamId);
  const { workspaceDir } = await validateRemovalWorkspace(opts.workspaceRoot, teamId);

  const notes: string[] = [];
  if (isProtectedTeamId(teamId)) notes.push(`protected-team:${teamId}`);

  const agentsToRemove = findAgentsToRemove(opts.cfgObj, teamId);

  const jobs = (opts.cronStore?.jobs ?? []) as CronJob[];
  const cron = planCronJobRemovals(jobs, teamId, { installedCronIds: opts.installedCronIds });

  const plan: RemoveTeamPlan = {
    teamId,
    workspaceDir,
    workspaceRoot: path.resolve(opts.workspaceRoot),
    openclawConfigPath: opts.openclawConfigPath,
    cronJobsPath: opts.cronJobsPath,
    agentsToRemove,
    cronJobsExact: cron.exact,
    cronJobsAmbiguous: cron.ambiguous,
    notes,
  };

  return plan;
}

export async function executeRemoveTeamPlan(opts: {
  plan: RemoveTeamPlan;
  includeAmbiguous?: boolean;
  cfgObj: Record<string, unknown>;
  cronStore: CronStore;
  persistConfig?: (config: Record<string, unknown>) => Promise<void>;
}) {
  const { plan } = opts;
  const teamId = plan.teamId;

  if (isProtectedTeamId(teamId)) {
    throw new Error(`Refusing to remove protected team: ${teamId}`);
  }

  // 1) Inspect workspace before making changes
  validateRemovalTeamId(teamId);
  if (!plan.workspaceRoot) throw new Error("Removal plan missing trusted workspace root");
  const { exists: workspaceExists } = await validateRemovalWorkspace(plan.workspaceRoot, teamId, plan.workspaceDir);

  // 2) Remove agents from config (works on `agents.entries` and legacy `agents.list`)
  const cfgObj = opts.cfgObj as AgentsConfigMutable;
  const existing = readAgents(cfgObj);
  const before = existing.length;
  const remove = new Set(plan.agentsToRemove);
  const kept = existing.filter((a) => !remove.has(String(a?.id ?? "")));
  if (kept.length !== before) writeAgents(cfgObj, kept);
  const after = kept.length;
  // Persist before deleting recovery metadata; a failed write leaves the workspace intact.
  if (kept.length !== before && opts.persistConfig) await opts.persistConfig(cfgObj);
  if (workspaceExists) await fs.rm(plan.workspaceDir, { recursive: true, force: true });

  // 3) Remove cron jobs from store
  const exactIds = new Set(plan.cronJobsExact.map((j) => j.id));
  const ambiguousIds = new Set(plan.cronJobsAmbiguous.map((j) => j.id));

  const removeIds = new Set<string>([...exactIds]);
  if (opts.includeAmbiguous) {
    for (const id of ambiguousIds) removeIds.add(id);
  }

  const beforeJobs = opts.cronStore.jobs.length;
  opts.cronStore.jobs = opts.cronStore.jobs.filter((j) => !removeIds.has(j.id));
  const afterJobs = opts.cronStore.jobs.length;

  const result: RemoveTeamResult = {
    ok: true,
    plan,
    removed: {
      workspaceDir: workspaceExists ? "deleted" : "missing",
      agentsRemoved: Math.max(0, before - after),
      cronJobsRemoved: Math.max(0, beforeJobs - afterJobs),
    },
  };

  return result;
}
