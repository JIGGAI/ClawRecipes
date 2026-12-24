import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk';
import { ToolsInvokeError } from '../src/toolsInvoke';
import { classifyError, errorCategoryLabel } from '../src/lib/workflows/workflow-error-classify';
import { readJsonFile, maybeReadTextFile } from '../src/lib/workflows/workflow-runner-io';
import { resolveCanonicalWorkspaceRoot } from '../src/lib/workspace';
import { parseTicketFilename } from '../src/lib/ticket-finder';

// Error classification is pure: these cases never invoke a transport.
describe('provider error presentation', () => {
  test.each([
    [402, 'funding'], [429, 'rate-limit'], [401, 'auth'], [403, 'auth'],
    [408, 'timeout'], [504, 'timeout'],
  ])('HTTP status %s selects category %s before message heuristics', (status, expected) => {
    expect(classifyError(new ToolsInvokeError('unrelated message', Number(status)))).toBe(expected);
  });

  test('HTTP status takes precedence over conflicting text', () => {
    expect(classifyError(new ToolsInvokeError('billing problem', 429))).toBe('rate-limit');
  });

  test.each([
    ['insufficient credits', 'funding'], ['billing account unavailable', 'funding'],
    ['payment required', 'funding'], ['quota exceeded', 'funding'],
    ['out of credits', 'funding'], ['budget limit', 'funding'],
    ['no active subscription', 'funding'], ['plan exceeded', 'funding'],
    ['rate limit reached', 'rate-limit'], ['too many requests', 'rate-limit'],
    ['request throttled', 'rate-limit'], ['unauthorized', 'auth'],
    ['invalid API key', 'auth'], ['forbidden', 'auth'],
    ['authentication failed', 'auth'], ['access denied', 'auth'],
    ['request timed out', 'timeout'], ['socket time out', 'timeout'],
    ['unrecognized fixture error', 'unknown'],
  ])('classifies ordinary message %s', (message, expected) => {
    expect(classifyError(new Error(message))).toBe(expected);
    expect(classifyError(message)).toBe(expected);
  });

  test('unmapped HTTP status falls back to its message', () => {
    expect(classifyError(new ToolsInvokeError('too many requests', 503))).toBe('rate-limit');
  });

  test('AbortError is a timeout even without timeout text', () => {
    const error = new Error('request cancelled'); error.name = 'AbortError';
    expect(classifyError(error)).toBe('timeout');
    expect(classifyError(undefined)).toBe('unknown');
    expect(classifyError(null)).toBe('unknown');
  });

  test.each([
    ['funding', 'Funding issue'], ['rate-limit', 'Rate limit'], ['auth', 'Authentication failure'],
    ['timeout', 'Timeout'], ['unknown', 'Unknown error'],
  ] as const)('category %s has an actionable human label', (category, label) => {
    expect(errorCategoryLabel(category)).toContain(label);
  });
});

describe('runner file readers on disposable files', () => {
  const roots: string[] = [];
  afterEach(async () => { await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true }))); });

  test('JSON reader returns structured data and surfaces malformed or missing files', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runner-read-contract-')); roots.push(root);
    const file = path.join(root, 'state.json');
    const state = { runId: 'fixture-run', values: [1, true, null], title: 'café' };
    await fs.writeFile(file, JSON.stringify(state));
    expect(await readJsonFile(file)).toEqual(state);
    await fs.writeFile(file, '{not json');
    await expect(readJsonFile(file)).rejects.toBeInstanceOf(SyntaxError);
    await expect(readJsonFile(path.join(root, 'absent.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  test('optional text preserves exact content, distinguishes empty from missing', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runner-text-contract-')); roots.push(root);
    const file = path.join(root, 'note.txt');
    await fs.writeFile(file, 'first\r\nsecond\n');
    expect(await maybeReadTextFile(file)).toBe('first\r\nsecond\n');
    await fs.writeFile(file, '');
    expect(await maybeReadTextFile(file)).toBe('');
    expect(await maybeReadTextFile(path.join(root, 'absent.txt'))).toBeNull();
  });
});

describe('pure workspace and ticket naming contracts', () => {
  afterEach(() => vi.unstubAllEnvs());
  test.each(['/fixture/workspace-demo', '/fixture/workspace-demo/roles/lead'])('canonical root for %s is the team sibling', (workspace) => {
    const api = { config: { agents: { defaults: { workspace } } } } as OpenClawPluginApi;
    expect(resolveCanonicalWorkspaceRoot(api)).toBe('/fixture/workspace');
  });
  test('ordinary workspace is preserved, and environment fallback is honored', () => {
    const api = { config: { agents: { defaults: { workspace: '/fixture/custom' } } } } as OpenClawPluginApi;
    expect(resolveCanonicalWorkspaceRoot(api)).toBe('/fixture/custom');
    vi.stubEnv('OPENCLAW_WORKSPACE', '/fixture/from-env');
    expect(resolveCanonicalWorkspaceRoot({ config: {} } as OpenClawPluginApi)).toBe('/fixture/from-env');
  });
  test('ticket filename parser preserves the padded number and complete slug', () => {
    expect(parseTicketFilename('0030-normal-ticket.md')).toEqual({ ticketNumStr: '0030', slug: 'normal-ticket' });
    expect(parseTicketFilename('30-normal-ticket.md')).toBeNull();
    expect(parseTicketFilename('0030-.md')).toBeNull();
    expect(parseTicketFilename('README.md')).toBeNull();
  });
});
