#!/usr/bin/env node
// Keeps bundled plugins aligned with their upstream releases and skills.
// A version is actionable only when both the GitHub tag and the npm package exist.

import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';


const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CONFIG_PATH = path.join(ROOT, '.github', 'plugin-sync.json');
const ROOT_README = path.join(ROOT, 'README.md');
const TEXT_EXTENSIONS = new Set(['.md', '.json', '.yml', '.yaml', '.txt', '.mjs', '.js', '.ts']);
const MAX_BUFFER = 64 * 1024 * 1024;

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const commit = args.includes('--commit');
const force = args.includes('--force');
const pluginFilter = optionValue('--plugin');

function optionValue(name) {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

function run(command, commandArgs) {
  try {
    return execFileSync(command, commandArgs, {
      cwd: ROOT,
      encoding: 'utf8',
      maxBuffer: MAX_BUFFER,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (error) {
    const stderr = error.stderr?.toString().trim();
    throw new Error(`${command} ${commandArgs.join(' ')} failed${stderr ? `: ${stderr}` : ''}`);
  }
}

function log(message) {
  console.log(message);
}

function parseVersion(value) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(value);
  return match ? match.slice(1).map(Number) : null;
}

function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] - right[i];
  }
  return 0;
}

function maxVersion(versions) {
  return versions.reduce(
    (max, version) => (max === null || compareVersions(version, max) > 0 ? version : max),
    null,
  );
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

function fetchTagVersions(plugin) {
  const output = run('git', ['ls-remote', '--tags', '--refs', plugin.repository]);
  const pattern = new RegExp(plugin.tagPattern);
  const versions = new Map();
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const tag = line.split('\t')[1]?.replace(/^refs\/tags\//, '');
    if (!tag) continue;
    const match = pattern.exec(tag);
    if (!match || !parseVersion(match[1])) continue;
    if (!versions.has(match[1])) versions.set(match[1], tag);
  }
  return versions;
}

async function fetchNpmMetadata(packageName) {
  const encoded = packageName.startsWith('@') ? packageName.replace('/', '%2f') : packageName;
  const response = await fetch(`https://registry.npmjs.org/${encoded}`, {
    headers: { accept: 'application/json' },
  });
  if (!response.ok) {
    throw new Error(`npm registry returned ${response.status} for ${packageName}`);
  }
  const metadata = await response.json();
  const versions = Object.keys(metadata.versions ?? {}).filter((version) => parseVersion(version));
  const tarballs = new Map(
    versions.map((version) => [version, metadata.versions[version]?.dist?.tarball]),
  );
  return { versions, tarballs };
}

async function extractNpmPackage(version, workDir, tarballUrl) {
  if (!tarballUrl) {
    throw new Error(`npm metadata has no tarball URL for version ${version}`);
  }
  const response = await fetch(tarballUrl);
  if (!response.ok) {
    throw new Error(`npm tarball download returned ${response.status} for ${tarballUrl}`);
  }
  const tarball = path.join(workDir, 'package.tgz');
  writeFileSync(tarball, Buffer.from(await response.arrayBuffer()));
  run('tar', ['-xzf', tarball, '-C', workDir]);
  return path.join(workDir, 'package');
}

function cloneTag(plugin, tag, workDir) {
  const cloneDir = path.join(workDir, 'repo');
  run('git', ['clone', '--depth', '1', '--branch', tag, '--single-branch', plugin.repository, cloneDir]);
  return cloneDir;
}

async function syncSkills(plugin, version, tag, tarballUrl) {
  if (dryRun) {
    log(`[dry-run] ${plugin.name}: would sync skills from ${plugin.skillsSource} source at ${version}`);
    return;
  }

  const workDir = mkdtempSync(path.join(tmpdir(), `plugin-sync-${plugin.name}-`));
  try {
    const sourceRoot =
      plugin.skillsSource === 'npm'
        ? await extractNpmPackage(version, workDir, tarballUrl)
        : cloneTag(plugin, tag, workDir);

    for (const mapping of plugin.skills) {
      const source = path.join(sourceRoot, mapping.from);
      if (!existsSync(source)) {
        throw new Error(`missing upstream skill path ${mapping.from} for ${plugin.name}@${version}`);
      }
      const target = path.join(ROOT, plugin.dir, mapping.to);
      rmSync(target, { recursive: true, force: true });
      cpSync(source, target, { recursive: true });
      log(`[${plugin.name}] synced ${mapping.to} from ${plugin.skillsSource}:${version}`);
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

function updateManifest(plugin, version) {
  if (dryRun) {
    log(`[dry-run] ${plugin.name}: would set manifest version to ${version}`);
    return;
  }

  const manifestPath = path.join(ROOT, plugin.dir, '.claude-plugin', 'plugin.json');
  const manifest = readJson(manifestPath);
  manifest.version = version;

  for (const server of Object.values(manifest.mcpServers ?? {})) {
    if (!Array.isArray(server.args)) continue;
    server.args = server.args.map((arg) => {
      if (typeof arg !== 'string') return arg;
      const prefix = `${plugin.npmPackage}@`;
      if (!arg.startsWith(prefix) || !parseVersion(arg.slice(prefix.length))) return arg;
      return `${prefix}${version}`;
    });
  }

  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  log(`[${plugin.name}] manifest version set to ${version}`);
}

function walkTextFiles(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkTextFiles(fullPath));
    } else if (entry.isFile() && TEXT_EXTENSIONS.has(path.extname(entry.name))) {
      files.push(fullPath);
    }
  }
  return files;
}

function updateVersionReferences(plugin, version) {
  const pattern = new RegExp(`${escapeRegExp(plugin.npmPackage)}@\\d+\\.\\d+\\.\\d+`, 'g');
  for (const filePath of walkTextFiles(path.join(ROOT, plugin.dir))) {
    const original = readFileSync(filePath, 'utf8');
    const updated = original.replace(pattern, `${plugin.npmPackage}@${version}`);
    if (updated === original) continue;
    if (!dryRun) writeFileSync(filePath, updated);
    log(
      `${dryRun ? '[dry-run] ' : ''}[${plugin.name}] updated version reference in ` +
        path.relative(ROOT, filePath),
    );
  }
}

function updateRootReadme(plugin, version) {
  const pattern = new RegExp(
    `(\\|\\s*\\[${escapeRegExp(plugin.name)}\\]\\(plugins/${escapeRegExp(plugin.name)}/\\)\\s*\\|\\s*)\\d+\\.\\d+\\.\\d+`,
  );
  const original = readFileSync(ROOT_README, 'utf8');
  if (!pattern.test(original)) {
    console.warn(`[${plugin.name}] README table row not found; skipped its version update`);
    return;
  }
  const updated = original.replace(pattern, `$1${version}`);
  if (updated === original) return;
  if (!dryRun) writeFileSync(ROOT_README, updated);
  log(`${dryRun ? '[dry-run] ' : ''}[${plugin.name}] updated README table to ${version}`);
}

function commitPlugin(plugin, message) {
  if (dryRun) {
    log(`[dry-run] ${plugin.name}: would commit "${message}"`);
    return;
  }

  const paths = [plugin.dir, 'README.md'];
  const changed = run('git', ['status', '--porcelain', '--', ...paths]);
  if (!changed) {
    log(`[${plugin.name}] no changes to commit`);
    return;
  }
  run('git', ['add', '--', ...paths]);
  run('git', ['commit', '-m', message]);
  log(`[${plugin.name}] committed: ${message}`);
}

async function processPlugin(plugin) {
  const manifest = readJson(path.join(ROOT, plugin.dir, '.claude-plugin', 'plugin.json'));
  const currentVersion = manifest.version;
  const tagVersions = fetchTagVersions(plugin);
  const npmMetadata = await fetchNpmMetadata(plugin.npmPackage);
  const publishedVersions = npmMetadata.versions;
  const publishedSet = new Set(publishedVersions);
  const sharedVersions = [...tagVersions.keys()].filter((version) => publishedSet.has(version));
  const targetVersion = maxVersion(sharedVersions);
  const latestTag = maxVersion([...tagVersions.keys()]);
  const latestPublished = maxVersion(publishedVersions);

  log(
    `[${plugin.name}] local=${currentVersion} latestTag=${latestTag ?? 'none'} ` +
      `latestNpm=${latestPublished ?? 'none'} target=${targetVersion ?? 'none'}`,
  );

  const versionChanged = Boolean(targetVersion && compareVersions(targetVersion, currentVersion) > 0);
  if (versionChanged) {
    await syncSkills(
      plugin,
      targetVersion,
      tagVersions.get(targetVersion),
      npmMetadata.tarballs.get(targetVersion),
    );
    updateManifest(plugin, targetVersion);
    updateVersionReferences(plugin, targetVersion);
    updateRootReadme(plugin, targetVersion);
    if (commit) {
      commitPlugin(plugin, `chore(${plugin.name}): upgrade to ${targetVersion} and sync skills`);
    }
    return;
  }

  if (force) {
    const tag = tagVersions.get(currentVersion);
    if (!tag) throw new Error(`no upstream tag found for ${plugin.name}@${currentVersion}`);
    await syncSkills(plugin, currentVersion, tag, npmMetadata.tarballs.get(currentVersion));
    updateVersionReferences(plugin, currentVersion);
    updateRootReadme(plugin, currentVersion);
    if (commit) {
      commitPlugin(plugin, `chore(${plugin.name}): sync skills`);
    }
    return;
  }

  log(`[${plugin.name}] up to date`);
  updateVersionReferences(plugin, currentVersion);
  updateRootReadme(plugin, currentVersion);
  if (commit) {
    commitPlugin(plugin, `chore(${plugin.name}): sync version references`);
  }
}

async function main() {
  const config = readJson(CONFIG_PATH);
  const plugins = pluginFilter
    ? config.plugins.filter((plugin) => plugin.name === pluginFilter)
    : config.plugins;

  if (pluginFilter && plugins.length === 0) {
    throw new Error(`unknown plugin: ${pluginFilter}`);
  }

  const failures = [];
  for (const plugin of plugins) {
    try {
      await processPlugin(plugin);
    } catch (error) {
      failures.push(plugin.name);
      console.error(`[${plugin.name}] ${error.message}`);
    }
  }

  if (failures.length > 0) {
    console.error(`Sync failed for: ${failures.join(', ')}`);
    process.exitCode = 1;
  }
}

await main();