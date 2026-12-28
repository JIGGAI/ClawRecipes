import type { OpenClawPluginApi } from 'openclaw/plugin-sdk';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseFrontmatter } from '../lib/recipe-frontmatter';
import { renderTemplate } from '../lib/template';
import { resolveTeamDir, resolveWorkspaceRoot } from '../lib/workspace';
import { HELPER_INSTALL_PYTHON } from '../lib/helper-generation';

/** Only the installed release's dependency closure is installable. No arbitrary
 * request-supplied Python, external fetch, workspace recipe, or shell command. */
export async function bundledHelperFiles(pluginRoot: string, teamId: string) {
  const { frontmatter } = parseFrontmatter(await fs.readFile(path.join(pluginRoot, 'recipes/default/development-team.md'), 'utf8'));
  const files = frontmatter.files as Array<{ path: string; template: string }>;
  const templates = frontmatter.templates as Record<string, string>;
  const bundle: Record<string, string> = {};
  for (const name of ['ticket-transition.py', 'operational_policy.py']) {
    const matches = files.filter(file => file.path === 'scripts/' + name);
    if (matches.length !== 1 || typeof templates[matches[0].template] !== 'string') throw new Error('Bundled helper closure unavailable');
    bundle[name] = renderTemplate(templates[matches[0].template], { teamId });
  }
  return bundle;
}

export async function handleHelperInstall(api: OpenClawPluginApi, opts: { teamId: string; requestJson: string }) {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(opts.teamId)) throw new Error('Invalid team id');
  if (Buffer.byteLength(opts.requestJson, 'utf8') > 4096) throw new Error('Helper request exceeds 4 KiB');
  const request = JSON.parse(opts.requestJson);
  if (!request || typeof request !== 'object' || Array.isArray(request)) throw new Error('Helper request must be an object');
  if (!['inspect', 'install', 'rollback'].includes(request.operation)) throw new Error('Unsupported helper operation');
  const runtime = api.runtime?.system;
  if (!runtime?.runCommandWithTimeout) throw new Error('Helper installation command runtime unavailable');
  // Uses the existing resolver (including deployment overrides/fallback), not a
  // claim of authoritative team registration or a legacy maintenance identity.
  const root = opts.teamId === 'main' ? resolveWorkspaceRoot(api) : resolveTeamDir(api, opts.teamId);
  if (!api.rootDir && request.operation === 'install') throw new Error('Installed plugin root unavailable');
  const bundle = request.operation === 'install' ? await bundledHelperFiles(api.rootDir!, opts.teamId) : {};
  const result = await runtime.runCommandWithTimeout(['python3', '-c', HELPER_INSTALL_PYTHON, root, opts.requestJson, JSON.stringify(bundle)], { cwd: root, timeoutMs: 30000 });
  if (result.code !== 0) throw new Error((result.stderr || result.stdout || 'Helper installation failed').trim());
  const receipt = JSON.parse(result.stdout);
  if (receipt.ok !== true || receipt.contract !== 'helper-generation-v1' || receipt.operation !== request.operation) throw new Error('Invalid helper installation receipt');
  if (receipt.root !== path.resolve(root)) throw new Error('Helper receipt workspace mismatch');
  return { ...receipt, teamId: opts.teamId };
}
