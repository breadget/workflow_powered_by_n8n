import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { InspectionRecord } from '../lib/inspection/protocol';
import {
  InspectionAutomationQueue,
  type InspectionAutomationEvent,
} from '../services/inspection/automation';

const TOKEN = 'local-automation-test-secret-32-characters-minimum';
const directories: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeAllConnections();
    });
  }
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

async function directory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'inspection-automation-'));
  directories.push(path);
  return path;
}

function record(id = 'saved-record-1', simulated = false): InspectionRecord {
  return {
    schemaVersion: 2,
    id,
    sampleId: '玻璃样片-001',
    deviceId: 'offline-import-1',
    capturedAt: null,
    processedAt: '2026-11-13T03:00:00.000Z',
    receivedAt: '2026-11-13T03:01:00.000Z',
    simulated,
    result: 'review',
    detectorVerdict: 'CANDIDATES_FOUND',
    defectCount: 1,
    algorithm: { name: 'darkfield-baseline', version: 'baseline-0.1.0' },
    parameters: {
      accessToken: 'should-never-be-forwarded',
      localPath: '/private/input/sample.png',
    },
    defects: [],
    fusedCandidates: [
      {
        id: 'candidate-1',
        coordinateSpace: 'fused',
        kind: 'scratch-candidate',
        confidence: null,
        bbox: { x: 0.2, y: 0.3, width: 0.4, height: 0.02 },
        measurements: {
          majorAxisPx: 80,
          minorAxisPx: 2,
          aspectRatio: 40,
          areaPx: 163,
          definition: 'min-area-rectangle-pixel-centres-v1',
        },
      },
    ],
    images: [
      {
        direction: 'front',
        mimeType: 'image/png',
        width: 256,
        height: 256,
        url: '/private/image/url',
      },
    ],
    notes: 'DO_NOT_FORWARD_NOTES_OR_BASE64: iVBORw0KGgo /Users/private/path',
  };
}

type HookResult = {
  status?: number;
  body?: unknown;
  raw?: string;
  headers?: Record<string, string>;
};

async function hook(
  respond: (
    event: InspectionAutomationEvent,
  ) => HookResult | Promise<HookResult> = (event) => ({
    body: { accepted: true, eventId: event.eventId },
  }),
) {
  const received: InspectionAutomationEvent[] = [];
  const server = createServer(async (request, response) => {
    assert.equal(request.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(request.headers['content-type'], 'application/json');
    let raw = '';
    for await (const chunk of request) raw += chunk.toString();
    const event = JSON.parse(raw) as InspectionAutomationEvent;
    received.push(event);
    const result = await respond(event);
    response.writeHead(result.status ?? 200, {
      'Content-Type': 'application/json',
      ...result.headers,
    });
    response.end(result.raw ?? JSON.stringify(result.body ?? {}));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    received,
    url: `http://127.0.0.1:${address.port}/webhook/inspection-record-saved`,
  };
}

async function entries(path: string) {
  const files = (await readdir(path)).filter((item) => item.endsWith('.json'));
  return Promise.all(
    files.map(async (filename) => ({
      path: join(path, filename),
      value: JSON.parse(await readFile(join(path, filename), 'utf8')),
    })),
  );
}

describe('optional inspection automation delivery', () => {
  it('sends only a bounded structured summary and preserves the original record', async () => {
    const stateDir = await directory();
    const endpoint = await hook();
    const queue = new InspectionAutomationQueue({
      stateDir,
      webhookUrl: endpoint.url,
      token: TOKEN,
    });
    const source = record();
    const before = JSON.stringify(source);
    await queue.enqueue(source);
    assert.deepEqual(await queue.dispatch(), {
      sent: 1,
      pending: 0,
      rejected: 0,
      skipped: 0,
    });
    assert.equal(
      endpoint.received[0].eventId,
      'inspection.record.saved:saved-record-1',
    );
    assert.equal(endpoint.received[0].record.capturedAt, null);
    assert.deepEqual(endpoint.received[0].record.pixelSummary, {
      unit: 'pixel',
      physicalUnitsIncluded: false,
      fusedCandidateCount: 1,
      majorAxisMaxPx: 80,
      minorAxisMinPx: 2,
      aspectRatioMax: 40,
    });
    const payload = JSON.stringify(endpoint.received[0]);
    for (const forbidden of [
      TOKEN,
      'DO_NOT_FORWARD',
      'iVBOR',
      '/private/',
      '/Users/',
      'accessToken',
      'dataBase64',
      'notes',
    ])
      assert.equal(payload.includes(forbidden), false, forbidden);
    const stored = await readFile((await entries(stateDir))[0].path, 'utf8');
    assert.equal(stored.includes(TOKEN), false);
    assert.equal(JSON.stringify(source), before);
    assert.equal((await entries(stateDir))[0].value.delivery.status, 'sent');
  });

  it('is idempotent for identical records and preserves a conflicting queued event', async () => {
    const stateDir = await directory();
    const endpoint = await hook();
    const queue = new InspectionAutomationQueue({
      stateDir,
      webhookUrl: endpoint.url,
      token: TOKEN,
    });
    await Promise.all([queue.enqueue(record()), queue.enqueue(record())]);
    assert.equal((await entries(stateDir)).length, 1);
    await assert.rejects(
      queue.enqueue({ ...record(), sampleId: 'different-sample' }),
      /conflict/,
    );
    assert.equal(
      (await entries(stateDir))[0].value.event.record.sampleId,
      '玻璃样片-001',
    );
    await queue.dispatch();
    await queue.enqueue(record());
    assert.deepEqual(await queue.dispatch(), {
      sent: 0,
      pending: 0,
      rejected: 0,
      skipped: 1,
    });
    assert.equal(endpoint.received.length, 1);
  });

  it('retains temporary failures with a stable event ID and bounded next-attempt delay', async () => {
    let now = Date.parse('2026-11-13T04:00:00.000Z');
    const stateDir = await directory();
    const endpoint = await hook((event) =>
      endpoint.received.length === 1
        ? { status: 503, raw: `sensitive upstream error ${TOKEN}` }
        : { body: { accepted: true, eventId: event.eventId } },
    );
    const queue = new InspectionAutomationQueue({
      stateDir,
      webhookUrl: endpoint.url,
      token: TOKEN,
      now: () => now,
    });
    await queue.enqueue(record());
    assert.deepEqual(await queue.dispatch(), {
      sent: 0,
      pending: 1,
      rejected: 0,
      skipped: 0,
    });
    assert.equal(
      (await entries(stateDir))[0].value.delivery.lastError,
      'http_503',
    );
    await queue.dispatch();
    assert.equal(endpoint.received.length, 1);
    now += 1_001;
    assert.equal((await queue.dispatch()).sent, 1);
    assert.equal(endpoint.received[0].eventId, endpoint.received[1].eventId);
    const stored = await readFile((await entries(stateDir))[0].path, 'utf8');
    assert.equal(stored.includes('sensitive upstream'), false);
    assert.equal(stored.includes(TOKEN), false);
    assert.equal((await entries(stateDir))[0].value.delivery.attempts, 2);
  });

  for (const status of [408, 425, 429, 500]) {
    it(`keeps HTTP ${status} pending`, async () => {
      const endpoint = await hook(() => ({ status }));
      const queue = new InspectionAutomationQueue({
        stateDir: await directory(),
        webhookUrl: endpoint.url,
        token: TOKEN,
      });
      await queue.enqueue(record());
      assert.equal((await queue.dispatch()).pending, 1);
    });
  }

  for (const status of [400, 401, 409]) {
    it(`permanently retains HTTP ${status} without silently retrying`, async () => {
      const stateDir = await directory();
      const endpoint = await hook(() => ({ status }));
      const queue = new InspectionAutomationQueue({
        stateDir,
        webhookUrl: endpoint.url,
        token: TOKEN,
      });
      await queue.enqueue(record());
      assert.equal((await queue.dispatch()).rejected, 1);
      await queue.dispatch();
      assert.equal(endpoint.received.length, 1);
      assert.equal(
        (await entries(stateDir))[0].value.delivery.status,
        'rejected',
      );
    });
  }

  for (const reply of [
    {
      body: {
        accepted: false,
        eventId: 'inspection.record.saved:saved-record-1',
      },
    },
    { body: { accepted: true, eventId: 'wrong-event-id' } },
    { raw: '<html>not a webhook ack</html>' },
    { raw: 'x'.repeat(5_000) },
  ]) {
    it('requires a matching bounded application-level acknowledgement', async () => {
      const stateDir = await directory();
      const endpoint = await hook(() => reply);
      const queue = new InspectionAutomationQueue({
        stateDir,
        webhookUrl: endpoint.url,
        token: TOKEN,
      });
      await queue.enqueue(record());
      assert.equal((await queue.dispatch()).pending, 1);
      assert.equal(
        (await entries(stateDir))[0].value.delivery.lastError,
        'invalid_ack',
      );
    });
  }

  it('never follows a redirect', async () => {
    const target = await hook();
    const redirect = await hook(() => ({
      status: 302,
      headers: { Location: target.url },
    }));
    const queue = new InspectionAutomationQueue({
      stateDir: await directory(),
      webhookUrl: redirect.url,
      token: TOKEN,
    });
    await queue.enqueue(record());
    assert.equal((await queue.dispatch()).rejected, 1);
    assert.equal(redirect.received.length, 1);
    assert.equal(target.received.length, 0);
  });

  it('suppresses simulated data unless explicitly enabled and reconciled', async () => {
    const stateDir = await directory();
    const endpoint = await hook();
    const options = { stateDir, webhookUrl: endpoint.url, token: TOKEN };
    const queue = new InspectionAutomationQueue(options);
    await queue.enqueue(record('synthetic-record-1', true));
    assert.equal(
      (await entries(stateDir))[0].value.delivery.status,
      'suppressed',
    );
    assert.equal((await queue.dispatch()).skipped, 1);
    assert.equal(endpoint.received.length, 0);
    const optedIn = new InspectionAutomationQueue({
      ...options,
      includeSimulated: true,
    });
    await optedIn.reconcile([record('synthetic-record-1', true)]);
    assert.equal((await optedIn.dispatch()).sent, 1);
    assert.equal(endpoint.received[0].record.simulated, true);
  });

  it('reconciles saved records after restart without duplicating successful deliveries', async () => {
    const stateDir = await directory();
    const endpoint = await hook();
    const options = { stateDir, webhookUrl: endpoint.url, token: TOKEN };
    // A record saved before enqueue can be recovered from the source archive.
    const first = new InspectionAutomationQueue(options);
    await first.reconcile([record()]);
    const restarted = new InspectionAutomationQueue(options);
    await restarted.reconcile([record()]);
    assert.equal((await restarted.dispatch()).sent, 1);
    const afterAck = new InspectionAutomationQueue(options);
    await afterAck.reconcile([record()]);
    assert.equal((await afterAck.dispatch()).skipped, 1);
    assert.equal(endpoint.received.length, 1);
  });

  it('retains network failures for later recovery without storing thrown secrets', async () => {
    let now = Date.parse('2026-11-13T04:00:00.000Z');
    const stateDir = await directory();
    const endpoint = await hook();
    const queue = new InspectionAutomationQueue({
      stateDir,
      webhookUrl: endpoint.url,
      token: TOKEN,
      now: () => now,
      fetch: (async () => {
        throw new Error(TOKEN);
      }) as typeof fetch,
    });
    await queue.enqueue(record());
    assert.equal((await queue.dispatch()).pending, 1);
    const stored = await readFile((await entries(stateDir))[0].path, 'utf8');
    assert.equal(stored.includes(TOKEN), false);
    assert.equal(
      (await entries(stateDir))[0].value.delivery.lastError,
      'network_error',
    );
    now += 1_001;
    const restarted = new InspectionAutomationQueue({
      stateDir,
      webhookUrl: endpoint.url,
      token: TOKEN,
      now: () => now,
    });
    assert.equal((await restarted.dispatch()).sent, 1);
  });

  it('coalesces concurrent dispatch callers in the same instance', async () => {
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const requestStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const endpoint = await hook(async (event) => {
      started();
      await gate;
      return { body: { accepted: true, eventId: event.eventId } };
    });
    const queue = new InspectionAutomationQueue({
      stateDir: await directory(),
      webhookUrl: endpoint.url,
      token: TOKEN,
    });
    await queue.enqueue(record());
    const first = queue.dispatch();
    const second = queue.dispatch();
    assert.equal(first, second);
    await requestStarted;
    release();
    assert.equal((await first).sent, 1);
    assert.equal((await second).sent, 1);
    assert.equal(endpoint.received.length, 1);
  });

  it('bounds the number of outbound attempts per dispatch', async () => {
    const endpoint = await hook();
    const queue = new InspectionAutomationQueue({
      stateDir: await directory(),
      webhookUrl: endpoint.url,
      token: TOKEN,
    });
    await queue.reconcile(
      Array.from({ length: 11 }, (_, index) => record(`record-${index}`)),
    );
    assert.deepEqual(await queue.dispatch(), {
      sent: 10,
      pending: 1,
      rejected: 0,
      skipped: 0,
    });
    assert.deepEqual(await queue.dispatch(), {
      sent: 1,
      pending: 0,
      rejected: 0,
      skipped: 10,
    });
  });

  it('preserves a corrupt queue file instead of transmitting or overwriting it', async () => {
    const stateDir = await directory();
    const endpoint = await hook();
    const queue = new InspectionAutomationQueue({
      stateDir,
      webhookUrl: endpoint.url,
      token: TOKEN,
    });
    await queue.enqueue(record());
    const entry = (await entries(stateDir))[0];
    const damaged = '{"queueVersion":1,"event":{"notes":"corrupt"}}';
    await writeFile(entry.path, damaged);
    assert.equal((await queue.dispatch()).rejected, 1);
    assert.equal(endpoint.received.length, 0);
    assert.equal(await readFile(entry.path, 'utf8'), damaged);
    await assert.rejects(queue.reconcile([record()]), /Could not reconcile/);
    assert.equal(await readFile(entry.path, 'utf8'), damaged);
  });

  it('validates URL and token configuration without contacting any host', () => {
    for (const url of [
      'http://example.com/webhook',
      'https://user:secret@example.com/webhook',
      'https://example.com/webhook?key=secret',
      'https://example.com/webhook#secret',
      'file:///private/file',
    ]) {
      assert.throws(
        () =>
          new InspectionAutomationQueue({
            stateDir: '/unused',
            webhookUrl: url,
            token: TOKEN,
          }),
      );
    }
    assert.throws(
      () =>
        new InspectionAutomationQueue({
          stateDir: '/unused',
          webhookUrl: 'http://127.0.0.1/webhook',
          token: 'short',
        }),
    );
    assert.doesNotThrow(
      () =>
        new InspectionAutomationQueue({
          stateDir: '/unused',
          webhookUrl: 'https://example.com/webhook',
          token: TOKEN,
        }),
    );
    assert.doesNotThrow(
      () =>
        new InspectionAutomationQueue({
          stateDir: '/unused',
          webhookUrl: 'http://[::1]/webhook',
          token: TOKEN,
        }),
    );
  });
});
