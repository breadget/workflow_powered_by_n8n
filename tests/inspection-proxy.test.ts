import assert from 'node:assert/strict';
import { afterEach, it, mock } from 'node:test';
import {
  inspectionRequestAllowed,
  proxyInspection,
} from '../lib/inspection/proxy';

const config = {
  url: 'http://127.0.0.1:8040',
  token: 'inspection-test-token-'.repeat(3),
};
const makeRequest = (path = 'status', init?: RequestInit) =>
  new Request(`http://127.0.0.1:3000/api/inspection/${path}`, init);
afterEach(() => mock.restoreAll());

it('limits preparation to loopback pages and rejects forged hosts, forwarded public callers and cross-site requests', () => {
  assert.equal(inspectionRequestAllowed(makeRequest()), true);
  assert.equal(
    inspectionRequestAllowed(
      makeRequest('status', {
        headers: { 'X-Forwarded-Host': '127.0.0.1:3000' },
      }),
    ),
    true,
  );
  assert.equal(
    inspectionRequestAllowed(
      new Request('http://localhost:3000/api/inspection/status'),
    ),
    true,
  );
  for (const request of [
    new Request('https://urtoris.cn/api/inspection/status'),
    makeRequest('status', { headers: { Host: 'urtoris.cn' } }),
    makeRequest('status', { headers: { Origin: 'https://evil.example' } }),
    makeRequest('status', { headers: { 'Sec-Fetch-Site': 'cross-site' } }),
    makeRequest('status', { headers: { 'X-Forwarded-Host': 'urtoris.cn' } }),
    makeRequest('status', { headers: { 'X-Real-IP': '203.0.113.2' } }),
    makeRequest('status', {
      headers: { 'X-Forwarded-For': '127.0.0.1, 203.0.113.2' },
    }),
  ])
    assert.equal(inspectionRequestAllowed(request), false);
});

it('does not contact anything when unconfigured or given a public backend address', async () => {
  const stub = mock.method(globalThis, 'fetch', async () => {
    throw new Error('should not fetch');
  });
  for (const settings of [
    {},
    { ...config, url: 'https://example.com' },
    { ...config, url: 'http://localhost:8040' },
    { ...config, url: 'http://127.0.0.1:8040/other' },
  ]) {
    const result = await proxyInspection(makeRequest(), 'status', settings);
    assert.equal(result.status, 503);
  }
  assert.equal(stub.mock.callCount(), 0);
});

it('forwards the internal bearer only to fixed service paths and strips private response headers', async () => {
  const stub = mock.method(
    globalThis,
    'fetch',
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      assert.equal(
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url,
        'http://127.0.0.1:8040/v1/records',
      );
      assert.equal(
        new Headers(init?.headers).get('Authorization'),
        `Bearer ${config.token}`,
      );
      return Response.json(
        { records: [] },
        {
          headers: {
            'Set-Cookie': 'internal-secret=1',
            'X-Backend-Token': config.token,
          },
        },
      );
    },
  );
  const result = await proxyInspection(
    makeRequest('records'),
    'records',
    config,
  );
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('Set-Cookie'), null);
  assert.equal(result.headers.get('X-Backend-Token'), null);
  assert.equal(result.headers.get('Cache-Control'), 'no-store');
  assert.ok(!(await result.text()).includes(config.token));
  assert.equal(stub.mock.callCount(), 1);
});

it('streams images with safe same-origin headers', async () => {
  mock.method(
    globalThis,
    'fetch',
    async () =>
      new Response(new Uint8Array([1, 2, 3]), {
        headers: { 'Content-Type': 'image/png' },
      }),
  );
  const result = await proxyInspection(
    makeRequest(),
    'records/sample_1/images/front',
    config,
  );
  assert.equal(result.headers.get('Content-Type'), 'image/png');
  assert.equal(result.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.deepEqual([...new Uint8Array(await result.arrayBuffer())], [1, 2, 3]);
});

it('serves only fixed fused evidence roles as read-only image paths', async () => {
  const stub = mock.method(
    globalThis,
    'fetch',
    async (input: Parameters<typeof fetch>[0]) => {
      assert.ok(input instanceof URL);
      assert.equal(
        input.href,
        'http://127.0.0.1:8040/v1/records/fused-1/artifacts/overlay',
      );
      return new Response(new Uint8Array([1, 2, 3]), {
        headers: { 'Content-Type': 'image/png' },
      });
    },
  );
  const path = 'records/fused-1/artifacts/overlay';
  const result = await proxyInspection(makeRequest(path), path, config);
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('Content-Type'), 'image/png');
  assert.deepEqual([...new Uint8Array(await result.arrayBuffer())], [1, 2, 3]);
  assert.equal(
    (
      await proxyInspection(
        makeRequest(path, { method: 'POST', body: '{}' }),
        path,
        config,
      )
    ).status,
    405,
  );
  for (const bad of [
    'records/fused-1/artifacts/front',
    'records/fused-1/artifacts/../secret',
    'records/fused-1/artifacts/%2e%2e',
  ])
    assert.equal(
      (await proxyInspection(makeRequest(), bad, config)).status,
      404,
    );
  assert.equal(stub.mock.callCount(), 1);
});

it('does not expose device ingestion, heartbeat or arbitrary service paths through browser proxy', async () => {
  const stub = mock.method(globalThis, 'fetch', async () => new Response());
  for (const path of [
    '../health',
    'records/a/../../status',
    'heartbeats',
    'records/a/images/top',
    'records/a?url=http://elsewhere',
  ]) {
    assert.equal(
      (await proxyInspection(makeRequest(), path, config)).status,
      404,
    );
  }
  assert.equal(
    (
      await proxyInspection(
        makeRequest('records', { method: 'POST', body: '{}' }),
        'records',
        config,
      )
    ).status,
    405,
  );
  assert.equal(stub.mock.callCount(), 0);
});

it('requires exact browser origin for demo writes and validates bounded JSON', async () => {
  const stub = mock.method(globalThis, 'fetch', async () =>
    Response.json({ record: { id: 'demo' } }, { status: 201 }),
  );
  assert.equal(
    (
      await proxyInspection(
        makeRequest('demo', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        }),
        'demo',
        config,
      )
    ).status,
    403,
  );
  for (const body of ['[]', '{"extra":true}', 'x'.repeat(1025)]) {
    const response = await proxyInspection(
      makeRequest('demo', {
        method: 'POST',
        headers: {
          Origin: 'http://127.0.0.1:3000',
          'Content-Type': 'application/json',
        },
        body,
      }),
      'demo',
      config,
    );
    assert.ok(response.status === 400 || response.status === 413);
  }
  const result = await proxyInspection(
    makeRequest('demo', {
      method: 'POST',
      headers: {
        Origin: 'http://127.0.0.1:3000',
        'Content-Type': 'application/json',
      },
      body: '{}',
    }),
    'demo',
    config,
  );
  assert.equal(result.status, 201);
  assert.equal(stub.mock.callCount(), 1);
});

it('does not follow upstream redirects or reveal configuration tokens on errors', async () => {
  mock.method(
    globalThis,
    'fetch',
    async () =>
      new Response(null, {
        status: 302,
        headers: { Location: 'https://outside.example' },
      }),
  );
  assert.equal(
    (await proxyInspection(makeRequest(), 'status', config)).status,
    502,
  );
  mock.restoreAll();
  mock.method(
    globalThis,
    'fetch',
    async () => new Response(`bad ${config.token}`, { status: 401 }),
  );
  const result = await proxyInspection(makeRequest(), 'status', config);
  assert.equal(result.status, 503);
  assert.ok(!(await result.text()).includes(config.token));
});
