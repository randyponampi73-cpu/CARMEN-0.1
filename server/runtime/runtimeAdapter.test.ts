import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  IsolatedSandboxRuntimeAdapter,
  RemoteRuntimeAdapter,
  RuntimeAdapterRegistry,
  runtimeAdapterRegistry,
} from './runtimeAdapter';
import { projectRuntime } from './sandbox';

describe('Pluggable RuntimeAdapter & RuntimeAdapterRegistry', () => {
  it('registers isolated-sandbox and remote-runner adapters and defaults to isolated-sandbox', () => {
    const overview = runtimeAdapterRegistry.getOverview({});
    assert.equal(overview.activeAdapterId, 'isolated-sandbox');
    const ids = overview.availableAdapters.map((a) => a.id);
    assert.ok(ids.includes('isolated-sandbox'));
    assert.ok(ids.includes('remote-runner'));
    assert.equal(overview.capabilities.mode, 'server-isolated');
    assert.equal(overview.capabilities.supportsNode, true);
    assert.equal(overview.capabilities.supportsNpm, true);
  });

  it('switches active adapter via CARMEN_RUNTIME_ADAPTER without modifying application callers', () => {
    const customRegistry = new RuntimeAdapterRegistry();
    customRegistry.register(new IsolatedSandboxRuntimeAdapter(projectRuntime));
    customRegistry.register(new RemoteRuntimeAdapter(() => ({ endpointUrl: null, authToken: null })));

    assert.equal(customRegistry.resolveActive({}).id, 'isolated-sandbox');
    assert.equal(customRegistry.resolveActive({ CARMEN_RUNTIME_ADAPTER: 'remote-runner' }).id, 'remote-runner');
    // Unknown adapter falls back safely to default isolated-sandbox
    assert.equal(customRegistry.resolveActive({ CARMEN_RUNTIME_ADAPTER: 'nonexistent' }).id, 'isolated-sandbox');
  });

  it('RemoteRuntimeAdapter fails closed honestly when unconfigured (never simulates execution)', async () => {
    const remote = new RemoteRuntimeAdapter(() => ({ endpointUrl: null, authToken: null }));
    const caps = remote.getCapabilities();
    assert.equal(caps.available, false);
    assert.equal(caps.supportsTerminal, false);
    assert.match(caps.reason || '', /REMOTE_RUNTIME_NOT_CONFIGURED/);

    const health = await remote.healthCheck();
    assert.equal(health.ok, false);
    assert.match(health.detail, /REMOTE_RUNTIME_NOT_CONFIGURED/);

    const exec = await remote.runCommandAsync('proj_test', 'node -v');
    assert.equal(exec.ok, false);
    assert.equal(exec.exitCode, 126);
    assert.match(exec.stderr, /REMOTE_RUNTIME_NOT_CONFIGURED/);
  });

  it('RemoteRuntimeAdapter rejects non-HTTPS or private/metadata SSRF endpoint URLs', async () => {
    const ssrfMetadata = new RemoteRuntimeAdapter(() => ({
      endpointUrl: 'http://169.254.169.254/latest/meta-data',
      authToken: 'secret-token',
    }));
    const caps = ssrfMetadata.getCapabilities();
    assert.equal(caps.available, false);
    assert.match(caps.reason || '', /REMOTE_RUNTIME_INVALID_URL/);

    const res = await ssrfMetadata.runCommandAsync('proj_test', 'ls');
    assert.equal(res.ok, false);
    assert.match(res.stderr, /REMOTE_RUNTIME_INVALID_URL/);
    assert.ok(!res.stderr.includes('secret-token'), 'Must never leak auth token in error output');
  });

  it('RemoteRuntimeAdapter supports opt-in internal single-label HTTP hostnames while blocking IP literals and metadata hosts', () => {
    const blockedByDefault = new RemoteRuntimeAdapter(() => ({
      endpointUrl: 'http://remote-runner:8787',
      authToken: 'secret-token',
    }));
    assert.equal(blockedByDefault.getCapabilities().available, false);
    assert.match(blockedByDefault.getCapabilities().reason || '', /REMOTE_RUNTIME_INVALID_URL/);

    const allowedInternal = new RemoteRuntimeAdapter(() => ({
      endpointUrl: 'http://remote-runner:8787',
      authToken: 'secret-token',
      allowInternalHttp: true,
    }));
    assert.equal(allowedInternal.getCapabilities().available, true);

    for (const unsafeUrl of [
      'http://169.254.169.254/latest/meta-data',
      'http://metadata.google.internal/',
      'http://metadata:80/',
      'http://10.0.0.5:8787',
      'http://user:pass@remote-runner:8787',
    ]) {
      const blocked = new RemoteRuntimeAdapter(() => ({
        endpointUrl: unsafeUrl,
        authToken: 'secret-token',
        allowInternalHttp: true,
      }));
      assert.equal(blocked.getCapabilities().available, false, `Expected ${unsafeUrl} to be rejected`);
      assert.match(blocked.getCapabilities().reason || '', /REMOTE_RUNTIME_INVALID_URL/);
    }
  });

  it('exposes factual WEBCONTAINER_FEASIBILITY metadata in RuntimeAdapterRegistry overview', () => {
    const overview = runtimeAdapterRegistry.getOverview({});
    assert.ok(overview.webContainerFeasibility);
    assert.equal(overview.webContainerFeasibility.supported, false);
    assert.equal(overview.webContainerFeasibility.status, 'not-integrated');
    assert.equal(overview.webContainerFeasibility.evaluatedPackage, '@webcontainer/api');
    assert.ok(overview.webContainerFeasibility.reasons.length >= 2);
  });
});
