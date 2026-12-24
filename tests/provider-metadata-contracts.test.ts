import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  getDriver, getAllDrivers, getDriversByType, getAvailableDrivers,
  getAvailableDriversByType, isDriverAvailable,
} from '../src/lib/workflows/media-drivers/registry';
import { loadConfigEnv, parseMediaOutput } from '../src/lib/workflows/media-drivers/utils';
import { parseDuration } from '../src/lib/workflows/media-drivers/types';
import { handleMediaDriversList } from '../src/handlers/media-drivers';

// Metadata/configuration only: no driver.invoke, script execution, media generation,
// credential discovery, provider transport or live configuration is used.
const images = ['nano-banana-pro', 'openai-image-gen'];
const videos = ['runway-video', 'klingai', 'luma-video'];
const keys = ['GEMINI_API_KEY', 'OPENAI_API_KEY', 'RUNWAYML_API_SECRET', 'LUMAAI_API_KEY'];
const slugs = (drivers: Array<{ slug: string }>) => drivers.map(d => d.slug);

describe('registry metadata and environment prerequisites', () => {
  test('known catalog is ordered, filterable and returned in a defensive array copy', () => {
    expect(slugs(getAllDrivers())).toEqual([...images, ...videos]);
    expect(slugs(getDriversByType('image'))).toEqual(images);
    expect(slugs(getDriversByType('video'))).toEqual(videos);
    expect(getDriversByType('audio')).toEqual([]);
    const copy = getAllDrivers(); copy.pop();
    expect(getAllDrivers()).toHaveLength(5);
  });

  test.each([
    ['nano-banana-pro', 'GEMINI_API_KEY'], ['openai-image-gen', 'OPENAI_API_KEY'],
    ['runway-video', 'RUNWAYML_API_SECRET'], ['luma-video', 'LUMAAI_API_KEY'],
  ])('%s requires nonblank %s', (slug, key) => {
    expect(getDriver(slug)?.requiredEnvVars).toEqual([key]);
    expect(isDriverAvailable(slug, {})).toBe(false);
    expect(isDriverAvailable(slug, { [key]: '   ' })).toBe(false);
    expect(isDriverAvailable(slug, { [key]: 'fixture-only-not-a-credential' })).toBe(true);
  });

  test('available lists filter by environment prerequisites, not remote credential validity', () => {
    const env = { OPENAI_API_KEY: 'fixture-only', RUNWAYML_API_SECRET: 'fixture-only' };
    expect(slugs(getAvailableDrivers(env))).toEqual(['openai-image-gen', 'runway-video', 'klingai']);
    expect(slugs(getAvailableDriversByType('image', env))).toEqual(['openai-image-gen']);
    expect(slugs(getAvailableDriversByType('video', env))).toEqual(['runway-video', 'klingai']);
    // Kling has no environment prerequisites. This does not certify its separate credential file.
    expect(getDriver('klingai')?.requiredEnvVars).toEqual([]);
  });

  test('generic metadata is lazy, cached and does not join the fixed catalog', () => {
    const first = getDriver('fixture-metadata-only');
    expect(first).toMatchObject({ slug: 'fixture-metadata-only', mediaType: 'image', requiredEnvVars: [], durationConstraints: null });
    expect(getDriver('fixture-metadata-only')).toBe(first);
    expect(slugs(getAllDrivers())).not.toContain('fixture-metadata-only');
  });
});

describe('provider listing from a disposable configuration home', () => {
  let home: string;
  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'provider-metadata-'));
    vi.stubEnv('HOME', home);
    for (const key of keys) vi.stubEnv(key, '');
    await fs.mkdir(path.join(home, '.openclaw'));
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(home, { recursive: true, force: true });
  });
  const configPath = () => path.join(home, '.openclaw', 'openclaw.json');

  test.each([
    { env: { OPENAI_API_KEY: 'fixture-only', IGNORED: 42 } },
    { env: { vars: { OPENAI_API_KEY: 'fixture-only', IGNORED: false } } },
  ])('supports documented flat and nested env shapes, strings only (%#)', async (config) => {
    await fs.writeFile(configPath(), JSON.stringify(config));
    expect(await loadConfigEnv()).toEqual({ OPENAI_API_KEY: 'fixture-only' });
  });

  test('missing, malformed and absent env blocks return an empty map', async () => {
    expect(await loadConfigEnv()).toEqual({});
    await fs.writeFile(configPath(), '{invalid');
    expect(await loadConfigEnv()).toEqual({});
    await fs.writeFile(configPath(), '{}');
    expect(await loadConfigEnv()).toEqual({});
  });

  test('listing merges config over environment and reports missing requirements and durations', async () => {
    vi.stubEnv('GEMINI_API_KEY', 'fixture-only');
    vi.stubEnv('OPENAI_API_KEY', 'fixture-process-value');
    await fs.writeFile(configPath(), JSON.stringify({ env: { vars: { OPENAI_API_KEY: ' ', RUNWAYML_API_SECRET: 'fixture-only' } } }));
    const entries = await handleMediaDriversList();
    expect(slugs(entries)).toEqual([...images, ...videos]);
    expect(entries.find(d => d.slug === 'nano-banana-pro')).toMatchObject({ available: true, missingEnvVars: [], durationConstraints: null });
    expect(entries.find(d => d.slug === 'openai-image-gen')).toMatchObject({ available: false, missingEnvVars: ['OPENAI_API_KEY'], durationConstraints: null });
    expect(entries.find(d => d.slug === 'runway-video')).toMatchObject({ available: true, missingEnvVars: [], durationConstraints: { minSeconds: 5, maxSeconds: 10, defaultSeconds: 10, stepSeconds: 5 } });
    expect(entries.find(d => d.slug === 'luma-video')).toMatchObject({ available: false, missingEnvVars: ['LUMAAI_API_KEY'] });
    expect(JSON.stringify(entries)).not.toContain('fixture-only');
    expect(JSON.stringify(entries)).not.toContain('fixture-process-value');
  });
});

describe('pure metadata parsers', () => {
  test.each([[undefined, '15'], [{ duration: '5s' }, '5'], [{ duration: 10 }, '10'], [{ duration: '9S' }, '9'], [{ duration: 0 }, '15'], [{ duration: -1 }, '15'], [{ duration: 'invalid' }, '15']])('duration %j resolves to %s', (config, expected) => {
    expect(parseDuration(config as Record<string, unknown> | undefined)).toBe(expected);
  });
  test('MEDIA marker parser returns a path without reading or generating any file', () => {
    expect(parseMediaOutput('progress\nMEDIA: /fixture/still.png \n')).toBe('/fixture/still.png');
    expect(parseMediaOutput('normal log with no marker')).toBe('');
  });
});
