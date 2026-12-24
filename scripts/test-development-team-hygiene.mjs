// Standalone regression: run with node scripts/test-development-team-hygiene.mjs.
// Deliberately excluded from the distributed plugin package (scripts/).
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import YAML from "yaml";

const recipePath = new URL("../recipes/default/development-team.md", import.meta.url);
const source = await fs.readFile(recipePath, "utf8");
const end = source.indexOf("\n---\n", 4);
assert.ok(end > 4);
const recipe = YAML.parse(source.slice(4, end));
const root = await fs.mkdtemp(path.join(os.tmpdir(), "recipes-hygiene-"));
try {
  const bin = path.join(root, "bin");
  await fs.mkdir(bin);
  // A restricted PATH proves rg is absent, rather than mocking its behavior.
  for (const name of ["bash", "dirname", "sed", "awk", "grep", "jq"]) {
    const found = spawnSync("/bin/sh", ["-c", "command -v " + name], { encoding: "utf8" });
    assert.equal(found.status, 0, "required test tool: " + name);
    await fs.symlink(found.stdout.trim(), path.join(bin, name));
  }
  await fs.mkdir(path.join(root, "scripts"));
  await fs.mkdir(path.join(root, "shared-context"));
  for (const lane of ["backlog", "in-progress", "testing", "done"]) {
    await fs.mkdir(path.join(root, "work", lane), { recursive: true });
  }
  for (const [file, key] of [
    ["ticket-hygiene.sh", "team.scripts_ticket_hygiene_sh"],
    ["ticket-hygiene-dev.sh", "team.scripts_ticket_hygiene_dev_sh"],
  ]) {
    const target = path.join(root, "scripts", file);
    await fs.writeFile(target, recipe.templates[key], { mode: 0o644 });
    assert.equal((await fs.stat(target)).mode & 0o111, 0);
  }
  await fs.writeFile(path.join(root, "shared-context/ticket-flow.json"), JSON.stringify({
    laneByOwner: { "dev-2": "in-progress", test: "testing", lead: "backlog" },
  }));
  assert.ok(!source.includes("Run " + String.fromCharCode(96) + "./scripts/ticket-hygiene"));
  assert.equal(source.split("Run " + String.fromCharCode(96) + "bash ./scripts/ticket-hygiene").length - 1, 5);
  const env = { ...process.env, PATH: bin };
  const run = (expected) => {
    const r = spawnSync(path.join(bin, "bash"), ["scripts/ticket-hygiene-dev.sh"], {
      cwd: root, env, encoding: "utf8", timeout: 10000,
    });
    assert.equal(r.status, expected, r.stdout + r.stderr);
    if (expected === 0) assert.equal(r.stdout.trim(), "OK");
    else assert.match(r.stderr, /\[FAIL\]/);
  };
  run(0);
  for (const owner of ["dev", "dev-2", "devops"]) {
    const queued = path.join(root, "work/backlog/0002-queued.md");
    await fs.writeFile(queued, "Owner: " + owner + "\nStatus: backlog\n"); run(0);
    await fs.unlink(queued);
  }
  const ticket = path.join(root, "work/in-progress/0001-fixture.md");
  await fs.writeFile(ticket, "Owner: dev-2\nStatus: in-progress\n"); run(0);
  await fs.writeFile(ticket, "Owner: dev-2\nStatus: backlog\n"); run(1);
  await fs.writeFile(ticket, "Owner: test\nStatus: in-progress\n"); run(1);
  await fs.unlink(ticket);
  await fs.writeFile(path.join(root, "work/testing/0001-fixture.md"), "Owner: lead\nStatus: testing\nQA: PASS\n"); run(0);
  await fs.writeFile(path.join(root, "work/testing/0001-fixture.md"), "Owner: lead\nStatus: testing\n"); run(1);
  console.log("PASS: empty, valid, status mismatch, owner mismatch, QA handoff, missing QA; no rg or executable script bits");
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
