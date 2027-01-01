import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import {
  CONFIG,
  DEFAULT_SECCOMP_PROFILE_PATH,
  buildSandboxSecurityArgs,
} from '../src/config.js';
import { buildWarmWorkerArgs } from '../src/containerPool.js';
import { buildDockerArgs } from '../src/dockerSandbox.js';
import { getLanguageConfig } from '../src/languages.js';
import { buildPtyDockerArgs } from '../src/ptySession.js';

const EXPECTED_SECURITY_FLAGS = [
  '--user=65534:65534',
  '--cap-drop=ALL',
  '--security-opt=no-new-privileges:true',
  `--security-opt=seccomp=${DEFAULT_SECCOMP_PROFILE_PATH}`,
];

test('seccomp-sandbox.json exists and blocks privileged / container-escape syscalls', () => {
  assert.equal(existsSync(DEFAULT_SECCOMP_PROFILE_PATH), true);
  const profile = JSON.parse(readFileSync(DEFAULT_SECCOMP_PROFILE_PATH, 'utf8'));

  assert.equal(profile.defaultAction, 'SCMP_ACT_ALLOW');
  assert.ok(Array.isArray(profile.architectures) && profile.architectures.length > 0);
  assert.ok(Array.isArray(profile.syscalls) && profile.syscalls.length > 0);

  const blocked = new Set();
  for (const rule of profile.syscalls) {
    if (rule.action === 'SCMP_ACT_ERRNO') {
      for (const name of rule.names || []) {
        blocked.add(name);
      }
    }
  }

  for (const dangerousSyscall of [
    'ptrace',
    'mount',
    'umount2',
    'chroot',
    'pivot_root',
    'kexec_load',
    'reboot',
    'init_module',
    'finit_module',
    'delete_module',
    'bpf',
    'setns',
    'unshare',
  ]) {
    assert.ok(
      blocked.has(dangerousSyscall),
      `Expected seccomp profile to block "${dangerousSyscall}"`,
    );
  }
});

test('buildSandboxSecurityArgs defaults to non-root nobody:nogroup, ALL caps dropped, no-new-privileges, and seccomp', () => {
  assert.equal(CONFIG.SECURITY.USER, '65534:65534');
  assert.equal(CONFIG.SECURITY.CAP_DROP, 'ALL');
  assert.equal(CONFIG.SECURITY.NO_NEW_PRIVILEGES, true);
  assert.deepEqual(buildSandboxSecurityArgs(), EXPECTED_SECURITY_FLAGS);
});

test('ephemeral sandbox, warm pool worker, and interactive PTY containers all enforce hardening flags', () => {
  const pyConfig = getLanguageConfig('python');

  const ephemeralArgs = buildDockerArgs({
    hostDir: '/tmp/job-sec-1',
    langConfig: pyConfig,
    containerName: 'choreo-sec-1',
  });

  const warmWorkerArgs = buildWarmWorkerArgs({
    workerName: 'choreo-warm-sec-1',
    langConfig: pyConfig,
  });

  const ptyArgs = buildPtyDockerArgs({
    hostDir: '/tmp/pty-sec-1',
    langConfig: pyConfig,
    containerName: 'choreo-pty-sec-1',
  });

  for (const [label, args] of [
    ['buildDockerArgs', ephemeralArgs],
    ['buildWarmWorkerArgs', warmWorkerArgs],
    ['buildPtyDockerArgs', ptyArgs],
  ]) {
    for (const flag of EXPECTED_SECURITY_FLAGS) {
      assert.ok(args.includes(flag), `${label} must include "${flag}"`);
    }
  }
});
