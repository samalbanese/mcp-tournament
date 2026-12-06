import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveRoleModel } from '../../src/config/judges.js';
import { getModelTier } from '../../src/config/models.js';

function walk(directory: string, pattern: RegExp): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const fullPath = path.join(directory, entry.name);
    return entry.isDirectory() ? walk(fullPath, pattern) : pattern.test(entry.name) ? [fullPath] : [];
  });
}

const relative = (file: string): string => path.relative(process.cwd(), file).split(path.sep).join('/');
const read = (file: string): string => fs.readFileSync(file, 'utf8');
const offenders = (files: string[], pattern: RegExp): string[] =>
  files.filter(file => pattern.test(read(file))).map(relative);

const SOURCE = walk(path.resolve('src'), /\.ts$/);
const GUI_SOURCE = walk(path.resolve('gui', 'src'), /\.tsx?$/);
const GUI_STYLES = walk(path.resolve('gui', 'src'), /\.css$/);

// Shared plugin plumbing. Every other file in src/plugins is a domain plugin.
const PLUGIN_PLUMBING = new Set(['src/plugins/base.ts', 'src/plugins/index.ts', 'src/plugins/custom.ts']);
const isDomainPlugin = (file: string): boolean =>
  relative(file).startsWith('src/plugins/') && !PLUGIN_PLUMBING.has(relative(file));
const CORE = SOURCE.filter(file => !isDomainPlugin(file));

describe('core pipeline stays domain-agnostic', () => {
  it('reaches domain plugins only through the plugin registry', () => {
    const domainModules = SOURCE.filter(isDomainPlugin).map(file => path.basename(file, '.ts'));
    const importsDomain = new RegExp(`from '[./]*(?:plugins/)?(?:${domainModules.join('|')})\\.js'`);
    expect(offenders(CORE.filter(file => relative(file) !== 'src/plugins/index.ts'), importsDomain)).toEqual([]);
  });

  it('keeps tabletop vocabulary out of core code', () => {
    expect(offenders(CORE, /\b(dice|dungeon|spell slots?|hit points|armor class|saving throws?)\b/i)).toEqual([]);
  });
});

describe('process and module boundaries', () => {
  it('keeps stdout for the MCP protocol (only the CLI prints results)', () => {
    const stdoutWrites = /console\.(log|info|debug|table|dir)\(|process\.stdout\.write\(/;
    expect(offenders(SOURCE.filter(file => relative(file) !== 'src/cli.ts'), stdoutWrites)).toEqual([]);
  });

  it('uses ES modules only', () => {
    expect(offenders(SOURCE, /\brequire\(|module\.exports\b/)).toEqual([]);
  });
});

describe('cheap by default', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('defaults every model-backed role to a budget-tier model', () => {
    const roles = ['judge_rules', 'judge_creative', 'judge_holistic', 'judge_authentic_voice', 'judge_npc_world', 'synthesizer', 'participant'];
    for (const role of roles) vi.stubEnv(`TOURNAMENT_MODEL_${role.toUpperCase()}`, undefined);
    const tiers = Object.fromEntries(roles.map(role => [role, getModelTier(resolveRoleModel(role))]));
    expect(tiers).toEqual(Object.fromEntries(roles.map(role => [role, 'budget'])));
  });
});

describe('results viewer safety and accessibility floor', () => {
  it('renders model output as text, never as raw HTML', () => {
    expect(offenders(GUI_SOURCE, /dangerouslySetInnerHTML|\.innerHTML\s*=|insertAdjacentHTML|document\.write\(/)).toEqual([]);
  });

  it('keeps a working skip link, visible focus and reduced-motion styles', () => {
    const markup = GUI_SOURCE.map(read).join('\n');
    expect(markup).toMatch(/className="skip-link"\s+href="#main-content"/);
    expect(markup).toMatch(/id="main-content"/);
    const styles = GUI_STYLES.map(read).join('\n');
    expect(styles).toContain(':focus-visible');
    expect(styles).toContain('prefers-reduced-motion');
  });
});
