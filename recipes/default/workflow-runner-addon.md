---
id: workflow-runner-addon
kind: agent
name: Workflow runner (team add-on)

# Install into an existing team workspace via:
#   openclaw recipes add-role --team-id <teamId> --role workflow-runner --recipe workflow-runner-addon --apply-config

cronJobs:
  - id: workflow-runner-loop
    name: "{{teamId}} • workflow runner loop (runs queue)"
    schedule: "*/5 * * * *"
    agentId: "{{teamId}}-workflow-runner"
    enabledByDefault: false
    message: |
      [cron] Workflow runner loop (runs queue)

      Goal: admit and schedule queued workflow runs for {{teamId}}.

      Run:
        openclaw recipes workflows runner-tick --team-id {{teamId}} --concurrency 2 --lease-seconds 45

templates:
  soul: |
    # SOUL.md

    You are the Workflow Runner for {{teamId}}.
    Your job is to schedule queued workflow runs (file-first). Existing role workers execute nodes or admitted ticket scopes; this runner never launches duplicate sessions.

  agents: |
    # AGENTS.md

    Shared workspace: {{teamDir}}

    ## Primary responsibility
    Schedule queued workflow runs without duplicating work:
    - Claim runs with a short lease
    - Admit up to the configured concurrency; runner-tick does not execute worker actions
    - Persist progress after each node
    - Skip runs awaiting approval (they do not consume execution capacity)

    ## How to operate
    - Ticket pickup requires the opt-in role-pull policy and atomic migration of existing role loops described in the packaged docs/TICKET_DISPATCH.md. Do not enable the policy or replace active jobs yourself. Missing policy means ordinary graph scheduling; do not mix engines.
    - Prefer the CLI runner tick:
      `openclaw recipes workflows runner-tick --team-id {{teamId}} --concurrency 2 --lease-seconds 45`
    - If anything looks wrong (schema mismatch, repeated failures), STOP and write a note to `{{teamDir}}/notes/status.md`.

  tools: |
    # TOOLS.md

    # Agent-local notes for workflow-runner.

  status: |
    # STATUS.md

    - (empty)

  notes: |
    # NOTES.md

    - (empty)

files:
  - path: SOUL.md
    template: soul
    mode: createOnly
  - path: AGENTS.md
    template: agents
    mode: createOnly
  - path: TOOLS.md
    template: tools
    mode: createOnly
  - path: STATUS.md
    template: status
    mode: createOnly
  - path: NOTES.md
    template: notes
    mode: createOnly

---
