import { describe, it, expect } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { requestedGuestCapabilities } from '@openchamber/sdk';
import { parseManifestJson } from '@openchamber/sdk/schemas';
import manifest from '../package.json';

const openchamber = manifest.openchamber;
const contributes = openchamber.contributes;
const extensionRoot = resolve(import.meta.dir, '..');

describe('Komodo Manifest', () => {
  it('parses against the SDK manifest schema', () => {
    const document = readFileSync(resolve(extensionRoot, 'package.json'), 'utf8');
    const result = parseManifestJson(document);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
  });
  it('has a semver version', () => {
    expect(manifest.version).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('has apiVersion 1', () => {
    expect(openchamber.apiVersion).toBe(1);
  });

  it('requires the host version that ships status sections', () => {
    expect(openchamber.engines.openchamber).toBe('>=2.4.0');
  });

  it('has a panel contribution with the Komodo icon', () => {
    expect(contributes.panel).toEqual({
      id: 'komodo',
      name: 'Komodo',
      icon: 'icon.svg',
      entry: 'panel/index.html',
    });
    expect(existsSync(resolve(extensionRoot, 'icon.svg'))).toBe(true);
  });

  it('uses a kebab-case panel id', () => {
    expect(contributes.panel.id).toMatch(/^[a-z][a-z0-9-]*$/);
  });

  it('attaches as a panel page', () => {
    expect(contributes.attach).toBe('panel');
    expect(contributes.page).toBe(true);
  });

  it('has a background entry for slash commands', () => {
    expect(contributes.background).toEqual({ entry: 'background/index.html' });
    expect(existsSync(resolve(extensionRoot, 'background/index.html'))).toBe(true);
  });

  it('declares a project-scoped Work Status section page', () => {
    expect(contributes.statusSection).toEqual({
      entry: 'status/index.html',
      title: 'Komodo',
      height: 280,
      defaultExpanded: false,
      requiresProject: true,
    });
    expect(existsSync(resolve(extensionRoot, 'status/index.html'))).toBe(true);
  });

  it('has a host service contribution', () => {
    expect(contributes.service.entry).toBe('service/main.js');
    expect(contributes.service.runtime).toBe('host');
  });

  it('declares an attach command for every chipped resource kind', () => {
    expect(contributes.commands.map((command) => command.name)).toEqual([
      'stack',
      'build',
      'deploy',
      'repo',
      'procedure',
    ]);
    for (const command of contributes.commands) {
      expect(command.description.length).toBeLessThanOrEqual(80);
    }
  });

  it('routes specific komodo MCP tools before the catch-all', () => {
    const matches = contributes.tools.map((tool) => tool.match);
    expect(matches[matches.length - 1]).toBe('mcp.komodo.*');
    expect(matches).toContain('mcp.komodo.komodo_list');
    expect(matches).toContain('mcp.komodo.komodo_execute');
    for (const tool of contributes.tools) {
      expect(tool.icon).toBe('icon.svg');
    }
  });

  it('asks for no declared capabilities beyond the service', () => {
    const record = contributes as Record<string, unknown>;
    expect(record.capabilities).toBeUndefined();
    expect(record.filesystem).toBeUndefined();
  });

  it('requests only the local service at install', () => {
    const document = readFileSync(resolve(extensionRoot, 'package.json'), 'utf8');
    const result = parseManifestJson(document);
    if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
    expect(requestedGuestCapabilities(result.manifest.contributes)).toEqual(['service']);
  });

  it('ships the license and third-party notice at the repository root', () => {
    expect(existsSync(resolve(extensionRoot, 'LICENSE'))).toBe(true);
    expect(existsSync(resolve(extensionRoot, 'THIRD-PARTY-NOTICES.md'))).toBe(true);
  });
});
