import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const repoRoot = process.cwd();

function read(relPath) {
  return readFileSync(path.join(repoRoot, relPath), 'utf8');
}

function jobBlock(source, jobName) {
  const match = source.match(
    new RegExp(`\\n  ${jobName}:\\n[\\s\\S]*?(?=\\n  [a-z0-9-]+:\\n|\\n*$)`, 'u')
  );
  return match?.[0] ?? '';
}

describe('release workflow publishing', () => {
  it('uses npm trusted publishing without globally self-upgrading npm', () => {
    const workflow = read('.github/workflows/release.yml');
    const publishJob = jobBlock(workflow, 'publish-npm');

    expect(workflow).toContain('workflow_dispatch:');
    expect(workflow).toContain('release_ref:');
    expect(publishJob).toContain('node-version: 24');
    expect(publishJob).toContain('package-manager-cache: false');
    expect(publishJob).toContain('npm --version');
    expect(publishJob).toContain('npm publish --access public');
    expect(publishJob).not.toMatch(/npm install -g npm@/u);
  });

  it('checks out the selected release ref before validation, tests, publish, and release creation', () => {
    const workflow = read('.github/workflows/release.yml');
    const jobs = ['validate', 'test', 'publish-npm', 'github-release'];

    for (const job of jobs) {
      expect(jobBlock(workflow, job)).toContain('ref: ${{ env.RELEASE_REF }}');
    }
  });

  it('opts the GitHub Release action into the Node 24 action runtime', () => {
    const workflow = read('.github/workflows/release.yml');
    const releaseJob = jobBlock(workflow, 'github-release');

    expect(releaseJob).toContain('FORCE_JAVASCRIPT_ACTIONS_TO_NODE24: true');
    expect(releaseJob).not.toContain('ACTIONS_ALLOW_USE_UNSECURE_NODE_VERSION');
  });

  it('serializes every runtime integration command', () => {
    for (const relPath of ['.github/workflows/ci.yml', '.github/workflows/release.yml']) {
      const workflow = read(relPath);
      expect(workflow.match(/--no-file-parallelism/gu)).toHaveLength(3);
    }
  });
});


/**
 * Returns the dedented `run: |` script of the first step in a job block that
 * contains the marker line.
 *
 * @param {string} job
 * @param {string} marker
 * @returns {string}
 */
function stepScript(job, marker) {
  const lines = job.split('\n');
  const start = lines.findIndex((line) => line.includes(marker));
  const runIndex = lines.findIndex((line, index) => index > start && /^\s+run: \|$/u.test(line));
  const indent = lines[runIndex].indexOf('run:') + 2;
  const body = [];
  for (const line of lines.slice(runIndex + 1)) {
    if (line.trim() !== '' && line.search(/\S/u) < indent) { break; }
    body.push(line.slice(indent));
  }
  return body.join('\n');
}

function runValidate(version) {
  const dir = mkdtempSync(path.join(tmpdir(), 'cas-release-validate-'));
  try {
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version }));
    const outputPath = path.join(dir, 'github-output');
    writeFileSync(outputPath, '');
    const script = stepScript(jobBlock(read('.github/workflows/release.yml'), 'validate'), 'id: check-version');
    const result = spawnSync('bash', ['-e', '-c', script], {
      cwd: dir,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, RELEASE_REF: `v${version}`, GITHUB_OUTPUT: outputPath },
    });
    expect(result.status, result.stderr).toBe(0);
    return Object.fromEntries(
      readFileSync(outputPath, 'utf8').trim().split('\n').map((line) => line.split('=', 2)),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runPublish({ version, distTag }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'cas-release-publish-'));
  try {
    const npmLog = path.join(dir, 'npm-args');
    writeFileSync(path.join(dir, 'npm'), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" > "${npmLog}"\n`);
    chmodSync(path.join(dir, 'npm'), 0o755);
    const script = stepScript(jobBlock(read('.github/workflows/release.yml'), 'publish-npm'), 'name: Publish to npm');
    const result = spawnSync('bash', ['-e', '-c', script], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        PATH: `${dir}:${process.env.PATH}`,
        RELEASE_VERSION: version,
        NPM_DIST_TAG: distTag,
      },
    });
    let npmArgs = null;
    try { npmArgs = readFileSync(npmLog, 'utf8').trim(); } catch { npmArgs = null; }
    return { status: result.status, npmArgs, stdout: result.stdout };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('release workflow dist-tag selection', () => {
  it('sends a prerelease to npm next and marks its GitHub Release as a prerelease', () => {
    const outputs = runValidate('8.0.0-rc.1');
    expect(outputs).toMatchObject({
      version: '8.0.0-rc.1',
      tag: 'v8.0.0-rc.1',
      'npm-dist-tag': 'next',
      prerelease: 'true',
    });
    const publish = runPublish({ version: outputs.version, distTag: outputs['npm-dist-tag'] });
    expect(publish.status).toBe(0);
    expect(publish.npmArgs).toBe('publish --access public --tag next');
  });

  it('sends a plain version to npm latest as a full GitHub Release', () => {
    const outputs = runValidate('8.0.0');
    expect(outputs).toMatchObject({
      version: '8.0.0',
      tag: 'v8.0.0',
      'npm-dist-tag': 'latest',
      prerelease: 'false',
    });
    const publish = runPublish({ version: outputs.version, distTag: outputs['npm-dist-tag'] });
    expect(publish.status).toBe(0);
    expect(publish.npmArgs).toBe('publish --access public --tag latest');
  });

  it('refuses to publish a prerelease under latest or with a missing dist-tag', () => {
    for (const distTag of ['latest', '']) {
      const publish = runPublish({ version: '8.0.0-rc.1', distTag });
      expect(publish.status).not.toBe(0);
      expect(publish.npmArgs).toBeNull();
    }
    const stable = runPublish({ version: '8.0.0', distTag: 'next' });
    expect(stable.status).not.toBe(0);
    expect(stable.npmArgs).toBeNull();
  });

  it('passes the prerelease flag to the GitHub Release', () => {
    const releaseJob = jobBlock(read('.github/workflows/release.yml'), 'github-release');
    expect(releaseJob).toContain("prerelease: ${{ needs.validate.outputs.prerelease == 'true' }}");
    const validateJob = jobBlock(read('.github/workflows/release.yml'), 'validate');
    expect(validateJob).toContain('npm-dist-tag: ${{ steps.check-version.outputs.npm-dist-tag }}');
    expect(validateJob).toContain('prerelease: ${{ steps.check-version.outputs.prerelease }}');
  });
});


describe('release test isolation', () => {
  it('runs the Node unit gate through COPY-based Docker in CI and publication', () => {
    for (const file of ['.github/workflows/ci.yml', '.github/workflows/release.yml']) {
      const source = read(file);
      expect(source).not.toMatch(/^\s+- run: pnpm test$/mu);
      expect(source).toContain('docker compose run --build --rm test-node');
    }
    expect(read('docker-compose.yml')).not.toMatch(/^\s+volumes:/mu);
  });
});


describe('platform test isolation', () => {
  it('dispatches platform checks directly to copied containers without a host test runner', () => {
    const command = JSON.parse(read('package.json')).scripts['test:platforms'];
    expect(command).not.toMatch(/\bbats\b/u);
    const commands = command.split(' && ');
    expect(commands).toHaveLength(3);
    for (const runtime of ['node', 'bun', 'deno']) {
      expect(commands).toContain(`docker compose run --build --rm test-${runtime}`);
    }
  });
});
