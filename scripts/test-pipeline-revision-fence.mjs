#!/usr/bin/env node
// Run only extracted recipe templates, never live team scripts or external sync sources.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import YAML from "yaml";
const source = fs.readFileSync(new URL("../recipes/default/development-team.md", import.meta.url), "utf8");
const recipe = YAML.parse(source.slice(4, source.indexOf("\n---\n", 4)));
const root = fs.mkdtempSync(path.join(os.tmpdir(), "pipeline-corrections-"));
try {
  for (const file of recipe.files.filter(f => f.path.endsWith(".py") || f.path.endsWith(".json"))) {
    const target = path.join(root, file.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, recipe.templates[file.template].replaceAll("{{teamDir}}", root).replaceAll("{{teamId}}", "fixture-team"));
  }
  const result = spawnSync("python3", ["-B", new URL("fixtures/pipeline-revision-fence.py", import.meta.url).pathname, root], { encoding: "utf8", timeout: 60000 });
  process.stdout.write(result.stdout || "");
  process.stderr.write(result.stderr || "");
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally { fs.rmSync(root, { recursive: true, force: true }); }
