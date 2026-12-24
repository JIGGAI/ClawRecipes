import { handleTicketService } from './src/lib/ticket-service';
import { recordTicketDispatchResult } from './src/lib/workflows/ticket-dispatch';
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import path from "node:path";
import fs from "node:fs/promises";
import JSON5 from "json5";
import {
  applyAgentSnippetsToOpenClawConfig,
  ensureMainFirstInAgentsList,
  loadOpenClawConfig,
  removeBindingsInConfig,
  type BindingMatch,
  upsertBindingInConfig,
  writeOpenClawConfig,
} from "./src/lib/recipes-config";
import { stableStringify } from "./src/lib/stable-stringify";
import { promptConfirmWithPlan, promptYesNo } from "./src/lib/prompt";
import {
  handleRecipesBind,
  handleRecipesBindings,
  handleRecipesList,
  handleRecipesShow,
  handleRecipesStatus,
  handleRecipesUnbind,
} from "./src/handlers/recipes";
import {
  handleInstallMarketplaceRecipe,
  handleInstallSkill,
} from "./src/handlers/install";
import {
  handleAssign,
  handleDispatch,
  handleHandoff,
  handleMoveTicket,
  handleTake,
  handleTickets,
  patchTicketField,
  patchTicketOwner,
  patchTicketStatus,
} from "./src/handlers/tickets";
import {
  handleMigrateTeamPlan,
  handleRemoveTeam,
  handleScaffoldTeam,
  executeMigrateTeamPlan,
} from "./src/handlers/team";
import { handleScaffold, scaffoldAgentFromRecipe } from "./src/handlers/scaffold";
import { handleAddRoleToTeam } from "./src/handlers/team-add-role";
import { reconcileRecipeCronJobs } from "./src/handlers/cron";
import { handleWorkflowsApprove, handleWorkflowsCleanupQueues, handleWorkflowsPollApprovals, handleWorkflowsResume, handleWorkflowsRun, handleWorkflowsRunnerOnce, handleWorkflowsRunnerTick, handleWorkflowsWorkerTick } from "./src/handlers/workflows";
import { handleMediaDriversList } from "./src/handlers/media-drivers";
import { listRecipeFiles, loadRecipeById, workspacePath } from "./src/lib/recipes";
import {
  executeWorkspaceCleanup,
  planWorkspaceCleanup,
} from "./src/lib/cleanup-workspaces";
import { resolveCanonicalWorkspaceRoot, resolveWorkspaceRoot } from "./src/lib/workspace";
import { handleHelperInstall } from "./src/handlers/helper-install";

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Emit machine-readable JSON to real stdout.
 *
 * Under `--json`, openclaw calls routeLogsToStderr() so diagnostics don't
 * pollute the JSON stream — but that reroutes `console.log` to stderr too,
 * which would send our payload to stderr (stdout ends up empty). openclaw does
 * NOT wrap `process.stdout.write`, so it reliably reaches stdout for callers
 * doing `JSON.parse(stdout)` (e.g. ClawKitchen's runOpenClaw). Use this for the
 * JSON output of any command that declares `--json`.
 */
function emitJson(payload: unknown): void {
  process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
}

function asString(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : (v == null ? fallback : String(v));
}

function extractEventText(evt: Record<string, unknown>, ctx: Record<string, unknown>, metadata: Record<string, unknown>): string {
  const msg = isRecord(evt["message"]) ? (evt["message"] as Record<string, unknown>) : {};
  const parts = Array.isArray(msg["content"]) ? (msg["content"] as unknown[]) : [];
  const texts = parts
    .map((part) => (isRecord(part) ? asString(part["text"]).trim() : ""))
    .filter(Boolean);
  if (texts.length) return texts.join("\n").trim();

  const direct = [
    evt["content"],
    ctx["content"],
    evt["text"],
    evt["body"],
    metadata["content"],
    metadata["text"],
    metadata["message"],
  ]
    .map((v) => asString(v).trim())
    .filter(Boolean);
  if (direct.length) return direct.join("\n");
  return "";
}

type ApprovalReply = {
  approved: boolean;
  code: string;
  note?: string;
};

function parseApprovalReply(text: string): ApprovalReply | null {
  const raw = String(text ?? '');
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .reverse();

  for (const line of lines) {
    const m = line.match(/\b(approve|decline)\b\s+([A-Z0-9]{4,8})(?:\s+(.+))?$/i);
    if (!m) continue;
    const verb = String(m[1] ?? '').toLowerCase();
    const code = String(m[2] ?? '').toUpperCase();
    const note = asString(m[3]).trim();
    return {
      approved: verb === 'approve',
      code,
      ...(note ? { note } : {}),
    };
  }

  const fallback = raw.match(/\b(approve|decline)\b\s+([A-Z0-9]{4,8})(?:\s+(.+))?/i);
  if (!fallback) return null;
  const verb = String(fallback[1] ?? '').toLowerCase();
  const code = String(fallback[2] ?? '').toUpperCase();
  const note = asString(fallback[3]).trim();
  return {
    approved: verb === 'approve',
    code,
    ...(note ? { note } : {}),
  };
}

function shouldProcessApprovalReply(channelHints: string[]): boolean {
  if (!channelHints.length) return true;
  return channelHints.some((v) => v.includes("telegram"));
}

const recipesPlugin = {
  id: "recipes",
  name: "Recipes",
  description: "Markdown recipes that scaffold agents and teams.",
  configSchema: {
    type: "object",
    additionalProperties: false,
    properties: {},
  },
  register(api: OpenClawPluginApi) {
    // Auto-approval via chat reply (MVP):
    // If a human replies `approve <code>` or `decline <code>` in the bound channel,
    // record the decision and resume the run.
    const approvalReplyHandler = async (evt: unknown, ctx: unknown) => {
        try {
          const e = isRecord(evt) ? evt : {};
          const c = isRecord(ctx) ? ctx : {};
          const metadata = isRecord(e["metadata"]) ? (e["metadata"] as Record<string, unknown>) : {};
          const text = extractEventText(e, c, metadata);
          if (!text) return;

          const reply = parseApprovalReply(text);
          if (!reply) return;

          const workspaceRoot = resolveCanonicalWorkspaceRoot(api);
          const parent = path.resolve(workspaceRoot, "..");
          const roots = Array.from(new Set([parent, workspaceRoot, path.join(workspaceRoot, "workspace")]));
          const channelHints = [
            c["channelId"],
            c["channel"],
            metadata["channelId"],
            metadata["channel"],
            metadata["provider"],
            metadata["source"],
            e["messageProvider"],
            e["channelId"],
            e["channel"],
            e["source"],
          ]
            .map((v) => asString(v).toLowerCase())
            .filter(Boolean);
          const isTelegram = shouldProcessApprovalReply(channelHints);

          // Only reject when the event explicitly identifies a different channel.
          // Some Telegram inbound payloads arrive without provider/channel metadata.
          if (!isTelegram) {
            console.error(`[recipes] approval reply ignored: non-telegram channel hints=${JSON.stringify(channelHints)} text=${JSON.stringify(text)}`);
            return;
          }

          const { approved, code, note } = reply;

          const teamDirs: string[] = [];
          for (const root of roots) {
            try {
              const entries = await fs.readdir(root, { withFileTypes: true });
              for (const d of entries) {
                if (d.isDirectory() && d.name.startsWith("workspace-")) teamDirs.push(path.join(root, d.name));
              }
            } catch {
              // ignore root read errors
            }
          }

          let found: { teamId: string; runId: string; approvalPath: string } | null = null;

          for (const teamDir of teamDirs) {
            const teamId = path.basename(teamDir).replace(/^workspace-/, "");
            const runsDir = path.join(teamDir, "shared-context", "workflow-runs");
            let runIds: string[] = [];
            try {
              runIds = (await fs.readdir(runsDir, { withFileTypes: true }))
                .filter((d) => d.isDirectory())
                .map((d) => d.name);
            } catch {
              continue;
            }

            for (const runId of runIds) {
              const approvalPath = path.join(runsDir, runId, "approvals", "approval.json");
              try {
                const raw = await fs.readFile(approvalPath, "utf8");
                const a = JSON.parse(raw) as { code?: string; status?: string; runId?: string; teamId?: string };
                if (String(a?.code ?? "").trim().toUpperCase() === code && String(a?.status ?? "") === "pending") {
                  found = { teamId: String(a?.teamId ?? teamId), runId: String(a?.runId ?? runId), approvalPath };
                  break;
                }
              } catch {
                // ignore
              }
            }
            if (found) break;
          }

          if (!found) {
            console.error(`[recipes] approval reply not matched: code=${code} text=${JSON.stringify(text)} hints=${JSON.stringify(channelHints)} roots=${JSON.stringify(roots)}`);
            return;
          }

          console.error(`[recipes] approval reply matched: code=${code} team=${found.teamId} run=${found.runId} path=${found.approvalPath} approved=${approved}`);
          const approvalNote = note || `${approved ? 'Approved' : 'Declined'} via Telegram (${code})`;
          await handleWorkflowsApprove(api, { teamId: found.teamId, runId: found.runId, approved, note: approvalNote });
          try {
            await handleWorkflowsResume(api, { teamId: found.teamId, runId: found.runId });
          } catch {
            // ignore
          }
        } catch (e) {
          console.error(`[recipes] approval reply handler error: ${(e as Error).message}`);
        }
    };

    api.on("message_received" as never, approvalReplyHandler as never, { priority: 50 } as unknown as { priority: number });


    // Ensure the agent config has a `main` agent marked as default.
    // Deferred to gateway_start because api.runtime.config.current() is not
    // available during register() in OpenClaw 2026.5.x.
    //
    // The before/after comparison must cover the whole `agents` section, not
    // just `agents.list`: on hosts that store agents at `agents.entries` the
    // legacy array is always absent, so comparing it alone reported a change on
    // every single start and rewrote the config each time.
    api.on("gateway_start", async () => {
      try {
        const cfgObj = await loadOpenClawConfig(api);
        const before = JSON.stringify(cfgObj.agents ?? null);
        ensureMainFirstInAgentsList(cfgObj, api);
        const after = JSON.stringify(cfgObj.agents ?? null);

        if (before !== after) {
          await writeOpenClawConfig(api, cfgObj);
          console.error("[recipes] ensured main agent is present and default");
        }
      } catch (e) {
        console.error(`[recipes] note: failed to ensure main agent in config: ${(e as Error).message}`);
      }
    });

    api.registerCli(
      ({ program }) => {
        const cmd = program.command("recipes").description("Manage markdown recipes (scaffold agents/teams)");

        cmd
          .command("list")
          .description("List available recipes (builtin + workspace)")
          .action(async () => {
            const rows = await handleRecipesList(api);
            console.log(JSON.stringify(rows, null, 2));
          });

        cmd
          .command("show")
          .description("Show a recipe by id")
          .argument("<id>", "Recipe id")
          .action(async (id: string) => {
            const md = await handleRecipesShow(api, id);
            console.log(md);
          });

        cmd
          .command("status")
          .description("Check for missing skills for a recipe (or all)")
          .argument("[id]", "Recipe id")
          .action(async (id?: string) => {
            const out = await handleRecipesStatus(api, id);
            console.log(JSON.stringify(out, null, 2));
          });

        type BindOptions = {
          match?: string;
          channel?: string;
          accountId?: string;
          guildId?: string;
          teamId?: string;
          peerKind?: string;
          peerId?: string;
        };

        const parseMatchFromOptions = (options: BindOptions): BindingMatch => {
          if (options.match) {
            return JSON5.parse(String(options.match)) as BindingMatch;
          }

          const match: BindingMatch = {
            channel: String(options.channel),
          };
          if (options.accountId) match.accountId = String(options.accountId);
          if (options.guildId) match.guildId = String(options.guildId);
          if (options.teamId) match.teamId = String(options.teamId);

          if (options.peerKind || options.peerId) {
            if (!options.peerKind || !options.peerId) {
              throw new Error("--peer-kind and --peer-id must be provided together");
            }
            let kind = String(options.peerKind);
            // Back-compat alias
            if (kind === "direct") kind = "dm";
            if (kind !== "dm" && kind !== "group" && kind !== "channel") {
              throw new Error("--peer-kind must be dm|group|channel (or direct as alias for dm)");
            }
            match.peer = { kind, id: String(options.peerId) };
          }

          return match;
        };

        cmd
          .command("bind")
          .description("Add/update a multi-agent routing binding (writes openclaw.json bindings[])")
          .requiredOption("--agent-id <agentId>", "Target agent id")
          .requiredOption("--channel <channel>", "Channel name (telegram|whatsapp|discord|slack|...) ")
          .option("--account-id <accountId>", "Channel accountId (if applicable)")
          .option("--peer-kind <kind>", "Peer kind (dm|group|channel) (aliases: direct->dm)")
          .option("--peer-id <id>", "Peer id (DM number/id, group id, or channel id)")
          .option("--guild-id <guildId>", "Discord guildId")
          .option("--team-id <teamId>", "Slack teamId")
          .option("--match <json>", "Full match object as JSON/JSON5 (overrides flags)")
          .action(async (options: BindOptions & { agentId?: string }) => {
            if (!options.agentId) throw new Error("--agent-id is required");
            const match = parseMatchFromOptions(options);
            const res = await handleRecipesBind(api, { agentId: options.agentId, match });
            console.log(JSON.stringify(res, null, 2));
            console.error("Binding written. Restart gateway if required for changes to take effect.");
          });

        cmd
          .command("unbind")
          .description("Remove routing binding(s) from openclaw.json bindings[]")
          .requiredOption("--channel <channel>", "Channel name")
          .option("--agent-id <agentId>", "Optional agent id; when set, removes only bindings for this agent")
          .option("--account-id <accountId>", "Channel accountId")
          .option("--peer-kind <kind>", "Peer kind (dm|group|channel)")
          .option("--peer-id <id>", "Peer id")
          .option("--guild-id <guildId>", "Discord guildId")
          .option("--team-id <teamId>", "Slack teamId")
          .option("--match <json>", "Full match object as JSON/JSON5 (overrides flags)")
          .action(async (options: BindOptions & { agentId?: string }) => {
            const match = parseMatchFromOptions(options);
            const res = await handleRecipesUnbind(api, { agentId: typeof options.agentId === "string" ? options.agentId : undefined, match });
            console.log(JSON.stringify({ ok: true, ...res }, null, 2));
            console.error("Binding(s) removed. Restart gateway if required for changes to take effect.");
          });

        cmd
          .command("bindings")
          .description("Show current bindings from openclaw config")
          .action(async () => {
            const bindings = await handleRecipesBindings(api);
            console.log(JSON.stringify(bindings, null, 2));
          });

        cmd
          .command("migrate-team")
          .description("Migrate a legacy team scaffold into the new workspace-<teamId> layout")
          .requiredOption("--team-id <teamId>", "Team id (must end with -team)")
          .option("--mode <mode>", "move|copy", "move")
          .option("--dry-run", "Print the plan without writing anything", false)
          .option("--overwrite", "Allow merging into an existing destination (dangerous)", false)
          .action(async (options: { teamId?: string; mode?: string; dryRun?: boolean; overwrite?: boolean }) => {
            if (!options.teamId) throw new Error("--team-id is required");
            const plan = await handleMigrateTeamPlan(api, { teamId: options.teamId, mode: options.mode, overwrite: options.overwrite });
            const dryRun = !!options.dryRun;
            if (dryRun) {
              console.log(JSON.stringify({ ok: true, dryRun: true, plan }, null, 2));
              return;
            }
            const result = await executeMigrateTeamPlan(api, plan);
            console.log(JSON.stringify(result, null, 2));
          });

        cmd
          .command("cleanup-workspaces")
          .description(
            "List (dry-run, default) or delete (with --yes) temporary test/scaffold team workspaces under your OpenClaw home directory"
          )
          .option("--yes", "Actually delete eligible workspaces")
          .option("--prefix <prefix>", "Allowed team id prefix (repeatable)", (v: string, acc: string[]) => [...(acc ?? []), v], [])
          .option("--json", "Output JSON")
          .action(async (options: { yes?: boolean; prefix?: string[]; json?: boolean }) => {
            const workspaceRoot = resolveWorkspaceRoot(api);
            const rootDir = path.resolve(workspaceRoot, "..");
            const prefixes = Array.isArray(options.prefix) && options.prefix.length
              ? options.prefix
              : undefined;
            const plan = await planWorkspaceCleanup({ rootDir, prefixes });
            const yes = !!options.yes;
            const result = await executeWorkspaceCleanup(plan, { yes });
            if (options.json) {
              emitJson(result);
              return;
            }
            if (result.dryRun) {
              const candidates = result.candidates;
              const skipped = result.skipped;
              if (candidates.length === 0 && skipped.length === 0) {
                console.log("No workspace-* directories found matching cleanup criteria.");
                return;
              }
              if (candidates.length) {
                console.log(`Would delete (${candidates.length}):`);
                for (const c of candidates) console.log(`  - ${c.dirName}`);
              }
              if (skipped.length) {
                console.log(`Skipped (${skipped.length}):`);
                for (const s of skipped) console.log(`  - ${s.dirName}: ${s.reason}`);
              }
            } else {
              if (result.deleted?.length) {
                console.log(`Deleted: ${result.deleted.join(", ")}`);
              }
              if (result.deleteErrors?.length) {
                for (const e of result.deleteErrors) {
                  console.error(`Error deleting ${e.path}: ${e.error}`);
                }
                process.exitCode = 1;
              }
            }
          });

        cmd
          .command("install-skill")
          .description(
            "Install a skill from ClawHub (confirmation-gated). Default: global (~/.openclaw/skills). Use --agent-id or --team-id for scoped installs.",
          )
          .argument("<skill>", "ClawHub skill slug (e.g. github)")
          .option("--yes", "Skip confirmation prompt")
          .option("--global", "Install into global shared skills (~/.openclaw/skills) (default when no scope flags)")
          .option("--agent-id <agentId>", "Install into a specific agent workspace (workspace-<agentId>)")
          .option("--team-id <teamId>", "Install into a team workspace (workspace-<teamId>)")
          .action(async (idOrSlug: string, options: { yes?: boolean; global?: boolean; agentId?: string; teamId?: string }) => {
            const res = await handleInstallSkill(api, {
              idOrSlug,
              yes: options.yes,
              global: options.global,
              agentId: options.agentId,
              teamId: options.teamId,
            });

            if (res.ok) {
              console.log(JSON.stringify(res, null, 2));
              return;
            }

            if (res.aborted === "non-interactive") {
              console.error("Refusing to prompt (non-interactive). Re-run with --yes.");
              process.exitCode = 2;
              return;
            }

            if (res.aborted === "user-declined") {
              console.error("Aborted; nothing installed.");
              return;
            }

            if (res.needCli) {
              console.error("\nSkill install requires the ClawHub CLI. Run the following then re-run this command:\n");
              for (const cmd of res.installCommands) {
                console.error("  " + cmd);
              }
              process.exitCode = 2;
              return;
            }
          });

        const runInstallRecipe = async (slug: string, opts: { registryBase?: string; overwrite?: boolean }) => {
          const res = await handleInstallMarketplaceRecipe(api, {
            slug,
            registryBase: opts.registryBase,
            overwrite: opts.overwrite,
          });
          console.log(JSON.stringify(res, null, 2));
        };

        cmd
          .command("install")
          .description("Install a marketplace recipe into your workspace recipes dir (by slug)")
          .argument("<idOrSlug>", "Marketplace recipe slug (e.g. development-team)")
          .option("--registry-base <url>", "Marketplace API base URL", "https://clawkitchen.ai")
          .option("--overwrite", "Overwrite existing recipe file")
          .action((slug: string, options: { registryBase?: string; overwrite?: boolean }) =>
            runInstallRecipe(slug, options)
          );

        cmd
          .command("install-recipe")
          .description("Alias for: recipes install <slug>")
          .argument("<slug>", "Marketplace recipe slug (e.g. development-team)")
          .option("--registry-base <url>", "Marketplace API base URL", "https://clawkitchen.ai")
          .option("--overwrite", "Overwrite existing recipe file")
          .action((slug: string, options: { registryBase?: string; overwrite?: boolean }) =>
            runInstallRecipe(slug, options)
          );

        cmd
          .command("dispatch")
          .description("Lead/dispatcher: turn a natural-language request into inbox + backlog ticket(s) + assignment stubs")
          .requiredOption("--team-id <teamId>", "Team id (workspace folder under teams/)")
          .option("--request <text>", "Natural-language request (if omitted, will prompt in TTY)")
          .option("--owner <owner>", "Ticket owner: dev|devops|lead|test", "dev")
          .option("--yes", "Skip review and write files without prompting")
          .action(async (options: { teamId?: string; request?: string; owner?: string; yes?: boolean }) => {
            if (!options.teamId) throw new Error("--team-id is required");
            let requestText = typeof options.request === "string" ? options.request.trim() : "";
            if (!requestText) {
              if (!process.stdin.isTTY) {
                throw new Error("Missing --request in non-interactive mode");
              }
              const readline = await import("node:readline/promises");
              const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
              try {
                requestText = (await rl.question("Request: ")).trim();
              } finally {
                rl.close();
              }
            }
            const dry = await handleDispatch(api, {
              teamId: options.teamId,
              requestText,
              owner: options.owner,
              dryRun: true,
            });
            const plan = (dry as { plan: unknown }).plan;
            const ok = await promptConfirmWithPlan(plan, "Write these files? (y/N)", { yes: options.yes });
            if (!ok) {
              if (!options.yes && !process.stdin.isTTY) {
                process.exitCode = 2;
                console.error("Refusing to prompt (non-interactive). Re-run with --yes.");
              } else {
                console.error("Aborted; no files written.");
              }
              return;
            }
            const res = await handleDispatch(api, {
              teamId: options.teamId,
              requestText,
              owner: options.owner,
            });
            if (res.nudgeQueued) {
              console.error(`[dispatch] Nudge queued: system event → agent:${options.teamId}-lead:main`);
            } else {
              console.error(`[dispatch] NOTE: Could not auto-nudge ${options.teamId}-lead (best-effort). Next steps:`);
              console.error(`- Option A (recommended): ensure the lead triage cron job is installed/enabled (lead-triage-loop).`);
              console.error(`  - If you declined cron installation during scaffold, re-run scaffold with cron installation enabled, or enable it in settings.`);
              console.error(`- Option B: manually run/open the lead once so it sees inbox/backlog updates.`);
              console.error(`- Option C (advanced): allow subagent messaging (if you want direct pings). Add allowAgents in config and restart gateway.`);
              console.error(`  { agents: { list: [ { id: "main", subagents: { allowAgents: ["${options.teamId}-lead"] } } ] } }`);
            }
            console.log(JSON.stringify({ ok: true, wrote: res.wrote }, null, 2));
          });

        cmd
          .command("remove-team")
          .description("Safe uninstall: remove a scaffolded team workspace + agents + stamped cron jobs")
          .requiredOption("--team-id <teamId>", "Team id")
          .option("--plan", "Print plan and exit")
          .option("--json", "Output JSON")
          .option("--yes", "Skip confirmation (apply destructive changes)")
          .option("--include-ambiguous", "Also remove cron jobs that only loosely match the team (dangerous)")
          .action(async (options: { teamId?: string; plan?: boolean; yes?: boolean; includeAmbiguous?: boolean }) => {
            if (!options.teamId) throw new Error("--team-id is required");
            const out = await handleRemoveTeam(api, {
              teamId: options.teamId,
              plan: options.plan,
              yes: options.yes,
              includeAmbiguous: options.includeAmbiguous,
            });
            if (out.ok === false && out.aborted === "non-interactive") {
              console.error("Refusing to prompt (non-interactive). Re-run with --yes or --plan.");
              process.exitCode = 2;
            }
            if (out.ok === false && out.aborted === "user-declined") {
              console.error("Aborted; no changes made.");
            }
            if (out.ok === false && !process.exitCode) process.exitCode = 1;
            const payload = "result" in out ? out.result : out;
            emitJson(payload);
            if (out.ok && "result" in out) {
              console.error("Restart required: openclaw gateway restart");
            }
          });

        cmd
          .command("ticket-service")
          .description("Capability-gated optimistic ticket mutations under the shared board lock")
          .requiredOption("--team-id <teamId>", "Team id")
          .requiredOption("--contract <contract>", "Required: ticket-mutation-v1")
          .requiredOption("--request-json <json>", "Bounded JSON request; no direct mutation fallback")
          .action(async (options: { teamId: string; contract: string; requestJson: string }) => {
            console.log(JSON.stringify(await handleTicketService(api, options), null, 2));
          });

        cmd
          .command("tickets")
          .description("List tickets for a team (backlog / in-progress / testing / done)")
          .requiredOption("--team-id <teamId>", "Team id")
          .option("--json", "Output JSON")
          .action(async (options: { teamId?: string; json?: boolean }) => {
            if (!options.teamId) throw new Error("--team-id is required");
            const out = await handleTickets(api, { teamId: options.teamId });
            if (options.json) {
              emitJson(out);
              return;
            }
            const print = (label: string, items: Array<{ id: string }>) => {
              console.log(`\n${label} (${items.length})`);
              for (const t of items) console.log(`- ${t.id}`);
            };
            console.log(`Team: ${out.teamId}`);
            print("Backlog", out.backlog);
            print("In progress", out.inProgress);
            print("Testing", out.testing);
            print("Done", out.done);
          });

        const workflows = cmd
          .command("workflows")
          .description("Workflow runner utilities (MVP)");

        workflows
          .command("run")
          .description("Run a workflow once (manual trigger). Reads from shared-context/workflows/")
          .requiredOption("--team-id <teamId>", "Team id (workspace-<teamId>)")
          .requiredOption("--workflow-file <file>", "Workflow filename under shared-context/workflows/")
          .action(async (options: { teamId?: string; workflowFile?: string }) => {
            const res = await handleWorkflowsRun(api, {
              teamId: String(options.teamId ?? ''),
              workflowFile: String(options.workflowFile ?? ''),
            });
            console.log(JSON.stringify(res, null, 2));
          });

        

        workflows
          .command("runner-once")
          .description("Claim and execute a single queued workflow run (intended for cron-driven runner)")
          .requiredOption("--team-id <teamId>", "Team id (workspace-<teamId>)")
          .option("--lease-seconds <n>", "Lease duration in seconds", (v: string) => Number(v))
          .option("--run-id <runId>", "Only claim this specific run id")
          .action(async (options: { teamId?: string; leaseSeconds?: number; runId?: string }) => {
            const res = await handleWorkflowsRunnerOnce(api, {
              teamId: String(options.teamId ?? ""),
              leaseSeconds: typeof options.leaseSeconds === "number" ? options.leaseSeconds : undefined,
              runId: options.runId,
            });
            console.log(JSON.stringify(res, null, 2));
          });

        workflows
          .command("runner-tick")
          .description("Admit eligible ticket scopes and schedule queued workflow nodes (no agent launch)")
          .requiredOption("--team-id <teamId>", "Team id (workspace-<teamId>)")
          .option("--concurrency <n>", "Max parallel active executions", (v: string) => Number(v))
          .option("--lease-seconds <n>", "Lease duration in seconds", (v: string) => Number(v))
          .action(async (options: { teamId?: string; concurrency?: number; leaseSeconds?: number }) => {
            const res = await handleWorkflowsRunnerTick(api, {
              teamId: String(options.teamId ?? ""),
              concurrency: typeof options.concurrency === "number" ? options.concurrency : undefined,
              leaseSeconds: typeof options.leaseSeconds === "number" ? options.leaseSeconds : undefined,
            });
            console.log(JSON.stringify(res, null, 2));
          });

        workflows
          .command("ticket-result")
          .description("Acknowledge first action, renew, or finish an admitted ticket scope (never closes ticket)")
          .requiredOption("--team-id <teamId>", "Team id")
          .requiredOption("--run-id <runId>", "Ticket dispatch run")
          .requiredOption("--claim-token <token>", "Token returned by worker-tick")
          .requiredOption("--outcome <outcome>", "started|renew|completed|blocked|failed")
          .requiredOption("--evidence <text>", "Concrete first action or outcome evidence")
          .action(async (options: { teamId: string; runId: string; claimToken: string; outcome: string; evidence: string }) => {
            console.log(JSON.stringify(await recordTicketDispatchResult(api, options), null, 2));
          });

        workflows
          .command("worker-tick")
          .description("Dequeue and execute up to N per-agent workflow tasks (pull-based worker)")
          .requiredOption("--team-id <teamId>", "Team id (workspace-<teamId>)")
          .requiredOption("--agent-id <agentId>", "Agent id (queue file name under shared-context/workflow-queues)")
          .option("--limit <n>", "Max tasks to execute", (v: string) => Number(v))
          .option("--worker-id <id>", "Worker id (for claim/lock attribution)")
          .action(async (options: { teamId?: string; agentId?: string; limit?: number; workerId?: string }) => {
            const res = await handleWorkflowsWorkerTick(api, {
              teamId: String(options.teamId ?? ""),
              agentId: String(options.agentId ?? ""),
              limit: typeof options.limit === "number" ? options.limit : undefined,
              workerId: typeof options.workerId === "string" ? options.workerId : undefined,
            });
            console.log(JSON.stringify(res, null, 2));
          });

workflows
          .command("approve")
          .description("Record an approval decision for an awaiting workflow run")
          .requiredOption("--team-id <teamId>", "Team id (workspace-<teamId>)")
          .requiredOption("--run-id <runId>", "Run id")
          .requiredOption("--approved <bool>", "true|false")
          .option("--note <note>", "Optional note")
          .action(async (options: { teamId?: string; runId?: string; approved?: string; note?: string }) => {
            const approved = String(options.approved ?? '').toLowerCase();
            const approvedBool = approved === 'true' || approved === '1' || approved === 'yes';
            const res = await handleWorkflowsApprove(api, {
              teamId: String(options.teamId ?? ''),
              runId: String(options.runId ?? ''),
              approved: approvedBool,
              ...(options.note ? { note: String(options.note) } : {}),
            });
            console.log(JSON.stringify(res, null, 2));
          });

        workflows
          .command("resume")
          .description("Resume an awaiting workflow run after approval decision is recorded")
          .requiredOption("--team-id <teamId>", "Team id (workspace-<teamId>)")
          .requiredOption("--run-id <runId>", "Run id")
          .action(async (options: { teamId?: string; runId?: string }) => {
            const res = await handleWorkflowsResume(api, {
              teamId: String(options.teamId ?? ''),
              runId: String(options.runId ?? ''),
            });
            console.log(JSON.stringify(res, null, 2));
          });

        workflows
          .command("media-drivers")
          .description("List available media generation drivers with env-var availability")
          .action(async () => {
            const drivers = await handleMediaDriversList();
            console.log(JSON.stringify(drivers));
          });

        workflows
          .command("poll-approvals")
          .description("Auto-resume any workflow runs whose approval decision has been recorded (approved/rejected)")
          .requiredOption("--team-id <teamId>", "Team id (workspace-<teamId>)")
          .option("--limit <n>", "Max approvals to process", (v: string) => Number(v))
          .action(async (options: { teamId?: string; limit?: number }) => {
            const res = await handleWorkflowsPollApprovals(api, {
              teamId: String(options.teamId ?? ''),
              limit: typeof options.limit === "number" ? options.limit : undefined,
            });
            console.log(JSON.stringify(res, null, 2));
          });

        workflows
          .command("cleanup-queues")
          .description("Remove stale queue tasks for runs that are completed, errored, or deleted")
          .requiredOption("--team-id <teamId>", "Team id (workspace-<teamId>)")
          .action(async (options: { teamId?: string }) => {
            const res = await handleWorkflowsCleanupQueues(api, {
              teamId: String(options.teamId ?? ''),
            });
            console.log(JSON.stringify(res, null, 2));
          });

        cmd
          .command("helper-install")
          .description("Inspect/install pinned helper generations; unmanaged legacy helpers fail closed")
          .requiredOption("--team-id <teamId>", "Existing configured team id")
          .requiredOption("--request-json <json>", "inspect, install or rollback with expected digests")
          .action(async (options: { teamId: string; requestJson: string }) => {
            console.log(JSON.stringify(await handleHelperInstall(api, options)));
          });

        cmd
          .command("move-ticket")
          .description("Move a ticket between backlog/in-progress/testing/done (updates Status: line)")
          .requiredOption("--team-id <teamId>", "Team id")
          .requiredOption("--ticket <ticket>", "Ticket id or number (e.g. 0007 or 0007-some-slug)")
          .requiredOption("--to <stage>", "Destination stage: backlog|in-progress|testing|done")
          .option("--completed", "When moving to done, add Completed: timestamp")
          .option("--yes", "Skip confirmation")
          .action(async (options: { teamId?: string; ticket?: string; to?: string; completed?: boolean; yes?: boolean }) => {
            if (!options.teamId || !options.ticket || !options.to) throw new Error("--team-id, --ticket, and --to are required");
            const dry = await handleMoveTicket(api, {
              teamId: options.teamId,
              ticket: options.ticket,
              to: options.to,
              completed: options.completed,
              dryRun: true,
            });
            const plan = (dry as { plan: { from: string; to: string } }).plan;
            const ok = await promptConfirmWithPlan(plan, `Move ticket to ${options.to}? (y/N)`, { yes: options.yes });
            if (!ok) {
              if (!options.yes && !process.stdin.isTTY) {
                process.exitCode = 2;
                console.error("Refusing to move without confirmation in non-interactive mode. Re-run with --yes.");
              } else {
                console.error("Aborted; no changes made.");
              }
              return;
            }
            const res = await handleMoveTicket(api, {
              teamId: options.teamId,
              ticket: options.ticket,
              to: options.to,
              completed: options.completed,
            });
            console.log(JSON.stringify({ ok: true, moved: { from: res.from, to: res.to } }, null, 2));
          });


        cmd
          .command("assign")
          .description("Assign a ticket to an owner (writes assignment stub + updates Owner: in ticket)")
          .requiredOption("--team-id <teamId>", "Team id")
          .requiredOption("--ticket <ticket>", "Ticket id or number (e.g. 0007 or 0007-some-slug)")
          .requiredOption("--owner <owner>", "Owner: dev|devops|lead|test")
          .option("--overwrite", "Overwrite existing assignment file")
          .option("--yes", "Skip confirmation")
          .action(async (options: { teamId?: string; ticket?: string; owner?: string; overwrite?: boolean; yes?: boolean }) => {
            if (!options.teamId || !options.ticket || !options.owner) throw new Error("--team-id, --ticket, and --owner are required");
            const { plan } = await handleAssign(api, {
              teamId: options.teamId,
              ticket: options.ticket,
              owner: options.owner,
              overwrite: options.overwrite,
              dryRun: true,
            });
            const ok = await promptConfirmWithPlan(plan, `Assign ticket to ${options.owner}? (y/N)`, { yes: options.yes });
            if (!ok) {
              if (!options.yes && !process.stdin.isTTY) {
                process.exitCode = 2;
                console.error("Refusing to assign without confirmation in non-interactive mode. Re-run with --yes.");
              } else {
                console.error("Aborted; no changes made.");
              }
              return;
            }
            const res = await handleAssign(api, {
              teamId: options.teamId,
              ticket: options.ticket,
              owner: options.owner,
              overwrite: options.overwrite,
            });
            console.log(JSON.stringify(res, null, 2));
          });

        cmd
          .command("take")
          .description("Shortcut: assign ticket to owner + move to in-progress")
          .requiredOption("--team-id <teamId>", "Team id")
          .requiredOption("--ticket <ticket>", "Ticket id or number")
          .option("--owner <owner>", "Owner: dev|devops|lead|test", "dev")
          .option("--yes", "Skip confirmation")
          .action(async (options: { teamId?: string; ticket?: string; owner?: string; overwrite?: boolean; yes?: boolean }) => {
            if (!options.teamId || !options.ticket) throw new Error("--team-id and --ticket are required");
            const dry = await handleTake(api, {
              teamId: options.teamId,
              ticket: options.ticket,
              owner: options.owner,
              overwrite: options.overwrite,
              dryRun: true,
            });
            const plan = (dry as { plan: { from: string; to: string; owner: string } }).plan;
            const ok = await promptConfirmWithPlan(plan, `Assign to ${plan.owner} and move to in-progress? (y/N)`, { yes: options.yes });
            if (!ok) {
              if (!options.yes && !process.stdin.isTTY) {
                process.exitCode = 2;
                console.error("Refusing to take without confirmation in non-interactive mode. Re-run with --yes.");
              } else {
                console.error("Aborted; no changes made.");
              }
              return;
            }
            const res = await handleTake(api, {
              teamId: options.teamId,
              ticket: options.ticket,
              owner: options.owner,
              overwrite: options.overwrite,
            });
            if (!("srcPath" in res)) throw new Error("Unexpected take result");
            console.log(
              JSON.stringify(
                { ok: true, plan: { from: res.srcPath, to: res.destPath, owner: options.owner ?? "dev" }, assignmentPath: res.assignmentPath },
                null,
                2
              )
            );
          });


        cmd
          .command("handoff")
          .description("QA handoff: move ticket to testing + assign to tester")
          .requiredOption("--team-id <teamId>", "Team id")
          .requiredOption("--ticket <ticket>", "Ticket id or number")
          .option("--tester <owner>", "Tester owner (default: test)", "test")
          .option("--overwrite", "Overwrite destination ticket file / assignment stub if they already exist")
          .option("--yes", "Skip confirmation")
          .action(async (options: { teamId?: string; ticket?: string; tester?: string; overwrite?: boolean; yes?: boolean }) => {
            if (!options.teamId || !options.ticket) throw new Error("--team-id and --ticket are required");
            const dry = await handleHandoff(api, {
              teamId: options.teamId,
              ticket: options.ticket,
              tester: options.tester,
              overwrite: options.overwrite,
              dryRun: true,
            });
            const plan = (dry as { plan: { from: string; to: string; tester: string; note?: string } }).plan;
            const ok = await promptConfirmWithPlan(plan, `Move to testing + assign to ${plan.tester}? (y/N)`, { yes: options.yes });
            if (!ok) {
              if (!options.yes && !process.stdin.isTTY) {
                process.exitCode = 2;
                console.error("Refusing to handoff without confirmation in non-interactive mode. Re-run with --yes.");
              } else {
                console.error("Aborted; no changes made.");
              }
              return;
            }
            const res = await handleHandoff(api, {
              teamId: options.teamId,
              ticket: options.ticket,
              tester: options.tester,
              overwrite: options.overwrite,
            });
            if (!("srcPath" in res)) throw new Error("Unexpected handoff result");
            console.log(
              JSON.stringify(
                { ok: true, plan: { from: res.srcPath, to: res.destPath, tester: options.tester ?? "test" }, assignmentPath: res.assignmentPath },
                null,
                2
              )
            );
          });

        cmd
          .command("complete")
          .description("Complete a ticket (move to done, set Status: done, and add Completed: timestamp). No confirmation prompt.")
          .requiredOption("--team-id <teamId>", "Team id")
          .requiredOption("--ticket <ticket>", "Ticket id or number")
          .option("--yes", "No-op for backward compatibility (complete has no confirmation)")
          .action(async (options: { teamId?: string; ticket?: string }) => {
            if (!options.teamId || !options.ticket) throw new Error("--team-id and --ticket are required");
            try {
              const res = await handleMoveTicket(api, {
                teamId: options.teamId,
                ticket: options.ticket,
                to: "done",
                completed: true,
              });
              console.log(JSON.stringify({ ok: true, moved: { from: res.from, to: res.to } }, null, 2));
            } catch (e) {
              process.exitCode = 1;
              throw e;
            }
          });

        const logScaffoldResult = (
          res: { ok: boolean; missingSkills?: string[]; installCommands?: string[] },
          recipeId: string
        ) => {
          if (res.ok === false && res.missingSkills && res.installCommands) {
            console.error(`Missing skills for recipe ${recipeId}: ${res.missingSkills.join(", ")}`);
            console.error(`Install commands (workspace-local):\n${res.installCommands.join("\n")}`);
            process.exitCode = 2;
            return;
          }
          if (res.ok === false) process.exitCode = 1;
          console.log(JSON.stringify(res, null, 2));
        };

        cmd
          .command("scaffold")
          .description("Scaffold an agent from a recipe")
          .argument("<recipeId>", "Recipe id")
          .requiredOption("--agent-id <id>", "Agent id")
          .option("--name <name>", "Agent display name")
          .option("--recipe-id <recipeId>", "Custom workspace recipe id to write (default: <agentId>)")
          .option("--overwrite", "Overwrite existing recipe-managed files")
          .option("--overwrite-recipe", "Overwrite the generated workspace recipe file (workspace/recipes/<agentId>.md) if it already exists")
          .option("--auto-increment", "If the workspace recipe id is taken, pick the next available <agentId>-2/-3/...")
          .option("--apply-config", "Write the agent into openclaw config (agents.list)")
          .option("--cron-installation <off|prompt|on>", "Request-scoped cron mode (defaults to Recipes config)")
          .action(async (recipeId: string, options: { agentId: string; name?: string; recipeId?: string; overwrite?: boolean; overwriteRecipe?: boolean; autoIncrement?: boolean; applyConfig?: boolean; cronInstallation?: "off" | "prompt" | "on" }) => {
            const res = await handleScaffold(api, {
              recipeId,
              cronInstallation: options.cronInstallation,
              agentId: options.agentId,
              name: options.name,
              recipeIdExplicit: options.recipeId,
              overwrite: options.overwrite,
              overwriteRecipe: options.overwriteRecipe,
              autoIncrement: options.autoIncrement,
              applyConfig: options.applyConfig,
            });
            logScaffoldResult(res, recipeId);
          });

        cmd
          .command("scaffold-team")
          .description("Scaffold a team (shared workspace + multiple agents) from a team recipe")
          .argument("<recipeId>", "Recipe id")
          .requiredOption("-t, --team-id <teamId>", "Team id")
          .option("--recipe-id <recipeId>", "Custom workspace recipe id to write (default: <teamId>)")
          .option("--overwrite", "Overwrite existing recipe-managed files")
          .option("--overwrite-recipe", "Overwrite the generated workspace recipe file (workspace/recipes/<teamId>.md) if it already exists")
          .option("--auto-increment", "If the workspace recipe id is taken, pick the next available <teamId>-2/-3/...")
          .option("--apply-config", "Write all team agents into openclaw config (agents.list)")
          .option("--enable-heartbeat", "Opt-in: install a default heartbeat cron for the team lead (and scaffold HEARTBEAT.md)")
          .option("--cron-installation <off|prompt|on>", "Request-scoped cron mode (defaults to Recipes config)")
          .action(async (recipeId: string, options: { teamId: string; recipeId?: string; overwrite?: boolean; overwriteRecipe?: boolean; autoIncrement?: boolean; applyConfig?: boolean; cronInstallation?: "off" | "prompt" | "on"; enableHeartbeat?: boolean }) => {
            const res = await handleScaffoldTeam(api, {
              recipeId,
              cronInstallation: options.cronInstallation,
              teamId: String(options.teamId),
              recipeIdExplicit: options.recipeId,
              overwrite: !!options.overwrite,
              overwriteRecipe: !!options.overwriteRecipe,
              autoIncrement: !!options.autoIncrement,
              applyConfig: !!options.applyConfig,
              enableHeartbeat: !!options.enableHeartbeat,
            });
            logScaffoldResult(res, recipeId);
          });

        cmd
          .command("add-role")
          .description("Install a role add-on into an existing team workspace (scaffolds roles/<role>/ + optional cron)")
          .requiredOption("--team-id <teamId>", "Team id (workspace-<teamId>)")
          .requiredOption("--role <role>", "Role name (e.g. workflow-runner)")
          .requiredOption("--recipe <recipeId>", "Agent recipe id to scaffold into roles/<role>/")
          .option("--agent-id <agentId>", "Optional explicit agent id (default: <teamId>-<role>)")
          .option("--overwrite", "Overwrite existing recipe-managed files in the role directory")
          .option("--apply-config", "Write the agent into openclaw config (agents.list)")
          .option("--no-cron", "Do not install/patch cron jobs from the add-on recipe")
          .action(async (options: { teamId?: string; role?: string; recipe?: string; agentId?: string; overwrite?: boolean; applyConfig?: boolean; cron?: boolean }) => {
            if (!options.teamId || !options.role || !options.recipe) throw new Error("--team-id, --role, and --recipe are required");
            const res = await handleAddRoleToTeam(api, {
              teamId: String(options.teamId),
              role: String(options.role),
              recipeId: String(options.recipe),
              agentId: typeof options.agentId === "string" ? String(options.agentId) : undefined,
              overwrite: !!options.overwrite,
              applyConfig: !!options.applyConfig,
              installCron: options.cron !== false,
            });
            logScaffoldResult(res, String(options.recipe));
          });

        cmd
          .command("kitchen-manifest")
          .description("Generate the Kitchen manifest file (pre-computed nav/shell data for ClawKitchen)")
          .option("--output <path>", "Override output path (default: ~/.openclaw/kitchen-manifest.json)")
          .action(async (options: { output?: string }) => {
            const { generateKitchenManifest } = await import("./src/lib/kitchen-manifest");
            const manifest = await generateKitchenManifest({
              api,
              outputPath: options.output || undefined,
            });
            console.log(JSON.stringify({ ok: true, generatedAt: manifest.generatedAt, teams: Object.keys(manifest.teams).length, agents: manifest.agents.length, recipes: manifest.recipes.length }));
          });

      },
      { commands: ["recipes"] },
    );
  },
};

// Internal helpers used by unit tests. Not part of the public plugin API.
export const __internal = {
  extractEventText,
  parseApprovalReply,
  shouldProcessApprovalReply,
  ensureMainFirstInAgentsList,
  upsertBindingInConfig,
  removeBindingsInConfig,
  stableStringify,
  workspacePath,
  listRecipeFiles,
  loadRecipeById,
  handleRecipesList,
  handleRecipesShow,
  handleRecipesStatus,
  handleRecipesBind,
  handleRecipesUnbind,
  handleRecipesBindings,
  handleTickets,
  handleMoveTicket,
  handleMigrateTeamPlan,
  executeMigrateTeamPlan,
  handleRemoveTeam,
  handleAssign,
  handleTake,
  handleHandoff,
  handleDispatch,
  handleInstallSkill,
  handleInstallMarketplaceRecipe,
  handleScaffold,
  handleScaffoldTeam,
  scaffoldAgentFromRecipe,
  promptYesNo,
  reconcileRecipeCronJobs,
  applyAgentSnippetsToOpenClawConfig,
  patchTicketField,
  patchTicketOwner,
  patchTicketStatus,
};

export default recipesPlugin;
