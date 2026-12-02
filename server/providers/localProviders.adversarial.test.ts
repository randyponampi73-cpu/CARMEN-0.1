import assert from 'node:assert/strict';
import test from 'node:test';
import {
  parseLocalProviderAllowlist,
  safeOutboundFetch,
  validateCustomBaseUrl,
  validateLocalProviderUrl,
} from '../security';
import { LMStudioAdapter, LocalProviderHealthMonitor, OllamaAdapter } from './localProviders';
import { OpenAICompatibleAdapter } from './openaiCompatible';
import type { ProviderAdapterConfig } from './types';

const LOOPBACK_LOOKUP = async () => [{ address: '127.0.0.1', family: 4 }];

test('adversarial local provider: default OFF when CARMEN_LOCAL_PROVIDER_ALLOWLIST is empty', async () => {
  const emptyEnv: NodeJS.ProcessEnv = {};
  assert.equal(parseLocalProviderAllowlist(emptyEnv).size, 0);

  const check = validateLocalProviderUrl('http://localhost:11434', emptyEnv);
  assert.equal(check.valid, false);
  assert.match(check.error || '', /dinonaktifkan|CARMEN_LOCAL_PROVIDER_ALLOWLIST/i);

  let transportCalled = false;
  const ollama = new OllamaAdapter({
    env: emptyEnv,
    lookupFn: LOOPBACK_LOOKUP,
    transportFn: async () => {
      transportCalled = true;
      return new Response('{}', { status: 200 });
    },
  });

  const cfg: ProviderAdapterConfig = {
    providerKeyId: 'k_local_off',
    provider: 'ollama',
    label: 'Ollama',
    apiKey: 'ollama-local',
    tierDeclared: 'free',
    baseUrl: 'http://localhost:11434',
  };

  await assert.rejects(() => ollama.listModels(cfg), /CARMEN_LOCAL_PROVIDER_ALLOWLIST/i);
  const testRes = await ollama.testConnection(cfg);
  assert.equal(testRes.ok, false);
  assert.equal(transportCalled, false, 'No network request may fire when allowlist is empty');

  const monitor = new LocalProviderHealthMonitor({
    lookupFn: LOOPBACK_LOOKUP,
    transportFn: async () => {
      transportCalled = true;
      return new Response('{}', { status: 200 });
    },
  });
  const health = await monitor.checkHealth('ollama', 'http://localhost:11434', { env: emptyEnv });
  assert.equal(health.status, 'disabled');
  assert.equal(transportCalled, false);
});

test('adversarial local provider: host or port outside admin allowlist is rejected', async () => {
  const env: NodeJS.ProcessEnv = {
    CARMEN_LOCAL_PROVIDER_ALLOWLIST: 'localhost:11434',
  };

  assert.equal(validateLocalProviderUrl('http://localhost:11434', env).valid, true);
  assert.equal(validateLocalProviderUrl('http://localhost:1234', env).valid, false);
  assert.equal(validateLocalProviderUrl('http://127.0.0.1:11434', env).valid, false);
  assert.equal(validateLocalProviderUrl('http://localhost:8080', env).valid, false);
  assert.equal(validateLocalProviderUrl('http://evil.example:11434', env).valid, false);

  const lm = new LMStudioAdapter({
    env,
    lookupFn: LOOPBACK_LOOKUP,
    transportFn: async () => {
      throw new Error('Transport must not be called for non-allowlisted host');
    },
  });
  const res = await lm.testConnection({
    providerKeyId: 'k_lm_blocked',
    provider: 'lmstudio',
    label: 'LM Studio',
    apiKey: 'lmstudio-local',
    tierDeclared: 'free',
    baseUrl: 'http://localhost:1234',
  });
  assert.equal(res.ok, false);
  assert.match(res.message, /tidak terdaftar|CARMEN_LOCAL_PROVIDER_ALLOWLIST/i);
});

test('adversarial local provider: Custom Provider cannot target allowlisted local hosts', async () => {
  // Even when admin allows localhost:11434 for Ollama, Custom Provider must stay strictly public HTTPS:443
  assert.equal(validateCustomBaseUrl('http://localhost:11434').valid, false);
  assert.equal(validateCustomBaseUrl('https://localhost:11434').valid, false);
  assert.equal(validateCustomBaseUrl('http://127.0.0.1:1234/v1').valid, false);
  assert.equal(validateCustomBaseUrl('https://127.0.0.1/v1').valid, false);

  const customAdapter = new OpenAICompatibleAdapter('custom');
  await assert.rejects(
    () =>
      customAdapter.listModels({
        providerKeyId: 'k_custom_local_attempt',
        provider: 'custom',
        label: 'Custom',
        apiKey: 'sk-custom',
        tierDeclared: 'paid',
        baseUrl: 'http://localhost:11434/v1',
      }),
    /HTTPS|lokal|SSRF/i
  );
});

test('adversarial local provider: cloud metadata (169.254.169.254) and non-loopback private ranges remain blocked even if added to allowlist', async () => {
  const poisonedEnv: NodeJS.ProcessEnv = {
    CARMEN_LOCAL_PROVIDER_ALLOWLIST: [
      '169.254.169.254:80',
      '169.254.169.254:11434',
      'metadata.google.internal:80',
      'metadata.goog:80',
      '10.0.0.5:11434',
      '172.16.0.10:11434',
      '192.168.1.25:11434',
      '[fe80::1]:11434',
      '[::ffff:169.254.169.254]:80',
      'localhost:11434',
    ].join(','),
  };

  const parsed = parseLocalProviderAllowlist(poisonedEnv);
  assert.equal(parsed.has('localhost:11434'), true);
  assert.equal(parsed.has('169.254.169.254:80'), false);
  assert.equal(parsed.has('169.254.169.254:11434'), false);
  assert.equal(parsed.has('metadata.google.internal:80'), false);
  assert.equal(parsed.has('metadata.goog:80'), false);
  assert.equal(parsed.has('10.0.0.5:11434'), false);
  assert.equal(parsed.has('172.16.0.10:11434'), false);
  assert.equal(parsed.has('192.168.1.25:11434'), false);
  assert.equal(parsed.has('[fe80::1]:11434'), false);
  assert.equal(parsed.has('[::ffff:169.254.169.254]:80'), false);

  for (const blockedUrl of [
    'http://169.254.169.254/latest/meta-data/',
    'http://169.254.169.254:11434/api/tags',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://metadata.goog/',
    'http://10.0.0.5:11434/api/tags',
    'http://172.16.0.10:11434/api/tags',
    'http://192.168.1.25:11434/api/tags',
    'http://[fe80::1]:11434/api/tags',
    'http://[::ffff:169.254.169.254]/latest/meta-data/',
  ]) {
    const check = validateLocalProviderUrl(blockedUrl, poisonedEnv);
    assert.equal(check.valid, false, `Expected ${blockedUrl} to remain blocked`);
  }
});

test('adversarial local provider: DNS rebinding and redirect pivot to metadata/private IP are blocked', async () => {
  const env: NodeJS.ProcessEnv = {
    CARMEN_LOCAL_PROVIDER_ALLOWLIST: 'localhost:11434,local-ollama.test:11434,host.docker.internal:11434',
  };

  // 1. Allowlisted host resolving to AWS/GCP metadata IP (DNS rebinding) must be rejected
  await assert.rejects(
    () =>
      safeOutboundFetch(
        'http://local-ollama.test:11434/api/tags',
        { method: 'GET' },
        {
          urlPolicy: 'local_provider',
          localAllowlistEnv: env,
          lookupFn: async () => [{ address: '169.254.169.254', family: 4 }],
          transportFn: async () => {
            throw new Error('Transport must not execute after metadata DNS rebinding');
          },
        }
      ),
    /metadata|link-local|SSRF/i
  );

  // 2. Allowlisted host resolving to RFC1918 10.0.0.5 must be rejected
  await assert.rejects(
    () =>
      safeOutboundFetch(
        'http://local-ollama.test:11434/api/tags',
        { method: 'GET' },
        {
          urlPolicy: 'local_provider',
          localAllowlistEnv: env,
          lookupFn: async () => [{ address: '10.0.0.5', family: 4 }],
          transportFn: async () => {
            throw new Error('Transport must not execute for non-loopback private IP');
          },
        }
      ),
    /non-loopback|DNS rebinding|SSRF/i
  );

  // 3. Even host.docker.internal must still reject cloud metadata 169.254.169.254
  await assert.rejects(
    () =>
      safeOutboundFetch(
        'http://host.docker.internal:11434/api/tags',
        { method: 'GET' },
        {
          urlPolicy: 'local_provider',
          localAllowlistEnv: env,
          lookupFn: async () => [{ address: '169.254.169.254', family: 4 }],
          transportFn: async () => {
            throw new Error('Transport must not execute for metadata IP on host.docker.internal');
          },
        }
      ),
    /metadata|link-local|SSRF/i
  );

  // 4. DNS is resolved ONCE and pinned IP is passed to transport; redirects from local provider are blocked (maxRedirects: 0)
  let lookupCalls = 0;
  let seenPinnedIp = '';
  await assert.rejects(
    () =>
      safeOutboundFetch(
        'http://localhost:11434/api/tags',
        { method: 'GET' },
        {
          urlPolicy: 'local_provider',
          localAllowlistEnv: env,
          maxRedirects: 5, // Must be overridden to 0 for local_provider
          lookupFn: async () => {
            lookupCalls += 1;
            return [{ address: '127.0.0.1', family: 4 }];
          },
          transportFn: async (ctx) => {
            seenPinnedIp = ctx.pinnedAddress;
            return new Response(null, {
              status: 302,
              headers: { location: 'http://169.254.169.254/latest/meta-data/' },
            });
          },
        }
      ),
    /redirect|pengalihan/i
  );
  assert.equal(lookupCalls, 1, 'DNS lookup must happen exactly once before pinned transport');
  assert.equal(seenPinnedIp, '127.0.0.1');
});

test('C-05: host.docker.internal strictly allows Docker gateway RFC1918/loopback IPs and blocks public, CGNAT, metadata, and unspecified IPs', async () => {
  const { isAllowedDockerHostGatewayIp } = await import('../security');
  const env: NodeJS.ProcessEnv = {
    CARMEN_LOCAL_PROVIDER_ALLOWLIST: 'host.docker.internal:11434',
  };

  // Direct helper assertions
  assert.equal(isAllowedDockerHostGatewayIp('172.17.0.1', env), true);
  assert.equal(isAllowedDockerHostGatewayIp('192.168.65.254', env), true);
  assert.equal(isAllowedDockerHostGatewayIp('10.0.2.2', env), true);
  assert.equal(isAllowedDockerHostGatewayIp('127.0.0.1', env), true);
  assert.equal(isAllowedDockerHostGatewayIp('::ffff:172.17.0.1', env), true);
  assert.equal(isAllowedDockerHostGatewayIp('8.8.8.8', env), false);
  assert.equal(isAllowedDockerHostGatewayIp('1.1.1.1', env), false);
  assert.equal(isAllowedDockerHostGatewayIp('2606:4700:4700::1111', env), false);
  assert.equal(isAllowedDockerHostGatewayIp('100.64.0.1', env), false);
  assert.equal(isAllowedDockerHostGatewayIp('169.254.169.254', env), false);
  assert.equal(isAllowedDockerHostGatewayIp('0.0.0.0', env), false);
  assert.equal(isAllowedDockerHostGatewayIp('::ffff:8.8.8.8', env), false);

  // Explicit CARMEN_DOCKER_HOST_GATEWAY_IP pin overrides RFC1918 broad match
  const pinnedEnv: NodeJS.ProcessEnv = {
    CARMEN_LOCAL_PROVIDER_ALLOWLIST: 'host.docker.internal:11434',
    CARMEN_DOCKER_HOST_GATEWAY_IP: '172.17.0.1',
  };
  assert.equal(isAllowedDockerHostGatewayIp('172.17.0.1', pinnedEnv), true);
  assert.equal(isAllowedDockerHostGatewayIp('192.168.65.254', pinnedEnv), false);

  // End-to-end safeOutboundFetch: legitimate Docker bridge gateway succeeds with pinned IP
  let seenGatewayIp = '';
  const okRes = await safeOutboundFetch(
    'http://host.docker.internal:11434/api/tags',
    { method: 'GET' },
    {
      urlPolicy: 'local_provider',
      localAllowlistEnv: env,
      lookupFn: async () => [{ address: '172.17.0.1', family: 4 }],
      transportFn: async (ctx) => {
        seenGatewayIp = ctx.pinnedAddress;
        return new Response('{"models":[]}', { status: 200 });
      },
    }
  );
  assert.equal(okRes.status, 200);
  assert.equal(seenGatewayIp, '172.17.0.1');

  // Adversarial DNS resolutions for host.docker.internal must ALL be rejected
  for (const maliciousIp of [
    { address: '8.8.8.8', family: 4 as const },
    { address: '2606:4700:4700::1111', family: 6 as const },
    { address: '100.64.0.1', family: 4 as const },
    { address: '0.0.0.0', family: 4 as const },
    { address: '::ffff:8.8.8.8', family: 6 as const },
  ]) {
    await assert.rejects(
      () =>
        safeOutboundFetch(
          'http://host.docker.internal:11434/api/tags',
          { method: 'GET' },
          {
            urlPolicy: 'local_provider',
            localAllowlistEnv: env,
            lookupFn: async () => [maliciousIp],
            transportFn: async () => {
              throw new Error(`Transport must NOT run for disallowed host.docker.internal IP ${maliciousIp.address}`);
            },
          }
        ),
      /host\.docker\.internal|gateway|SSRF|metadata|link-local/i,
      `Expected host.docker.internal -> ${maliciousIp.address} to be blocked`
    );
  }
});
