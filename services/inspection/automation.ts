/** Optional, single-process delivery of saved-record summaries. Never controls a device. */
import { createHash, randomUUID } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
} from 'node:fs/promises';
import { isIP } from 'node:net';
import { join, resolve } from 'node:path';
import type { InspectionRecord } from '../../lib/inspection/protocol';

const EVENT_TYPE = 'inspection.record.saved';
const MAX_EVENT_BYTES = 16 * 1024;
const MAX_QUEUE_BYTES = 24 * 1024;
const MAX_ACK_BYTES = 4 * 1024;
const MAX_BATCH = 10;
const REQUEST_TIMEOUT_MS = 5_000;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;

export interface InspectionAutomationEvent {
  schemaVersion: 1;
  eventType: 'inspection.record.saved';
  eventId: string;
  record: {
    recordId: string;
    sampleId: string;
    deviceId: string;
    capturedAt: string | null;
    processedAt: string | null;
    receivedAt: string;
    simulated: boolean;
    result: 'pass' | 'review' | 'fail' | 'error';
    detectorVerdict: 'CANDIDATES_FOUND' | 'NO_CANDIDATES' | null;
    defectCount: number;
    algorithm: { name: string; version: string };
    pixelSummary: {
      unit: 'pixel';
      physicalUnitsIncluded: false;
      fusedCandidateCount: number;
      majorAxisMaxPx: number | null;
      minorAxisMinPx: number | null;
      aspectRatioMax: number | null;
    };
  };
}

type DeliveryState = 'pending' | 'sent' | 'rejected' | 'suppressed';
interface QueueEntry {
  queueVersion: 1;
  event: InspectionAutomationEvent;
  fingerprint: string;
  delivery: {
    status: DeliveryState;
    attempts: number;
    updatedAt: string;
    nextAttemptAt: string | null;
    lastError: string | null;
  };
}

export interface InspectionAutomationOptions {
  stateDir: string;
  webhookUrl: string;
  token: string;
  includeSimulated?: boolean;
  now?: () => number;
  fetch?: typeof globalThis.fetch;
}

export interface InspectionAutomationDispatchSummary {
  sent: number;
  pending: number;
  rejected: number;
  skipped: number;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(object[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function fingerprint(value: unknown): string {
  return createHash('sha256').update(canonical(value)).digest('hex');
}

function exactObject(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid automation data object.');
  const result = value as Record<string, unknown>;
  if (
    Object.keys(result).length !== keys.length ||
    keys.some((key) => !Object.hasOwn(result, key))
  )
    throw new Error('Unexpected automation data fields.');
  return result;
}

function validText(value: unknown, maximum: number): boolean {
  return typeof value === 'string' && !!value.trim() && value.length <= maximum;
}

function validDate(value: unknown, nullable = false): boolean {
  return (
    (nullable && value === null) ||
    (typeof value === 'string' &&
      value.length <= 40 &&
      Number.isFinite(Date.parse(value)))
  );
}

function validCount(value: unknown): boolean {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function validMetric(value: unknown): boolean {
  return (
    value === null ||
    (typeof value === 'number' && Number.isFinite(value) && value >= 0)
  );
}

function validateEvent(
  value: unknown,
): asserts value is InspectionAutomationEvent {
  const event = exactObject(value, [
    'schemaVersion',
    'eventType',
    'eventId',
    'record',
  ]);
  const record = exactObject(event.record, [
    'recordId',
    'sampleId',
    'deviceId',
    'capturedAt',
    'processedAt',
    'receivedAt',
    'simulated',
    'result',
    'detectorVerdict',
    'defectCount',
    'algorithm',
    'pixelSummary',
  ]);
  const algorithm = exactObject(record.algorithm, ['name', 'version']);
  const pixels = exactObject(record.pixelSummary, [
    'unit',
    'physicalUnitsIncluded',
    'fusedCandidateCount',
    'majorAxisMaxPx',
    'minorAxisMinPx',
    'aspectRatioMax',
  ]);
  if (
    event.schemaVersion !== 1 ||
    event.eventType !== EVENT_TYPE ||
    typeof record.recordId !== 'string' ||
    !ID_PATTERN.test(record.recordId) ||
    event.eventId !== `${EVENT_TYPE}:${record.recordId}` ||
    typeof record.deviceId !== 'string' ||
    !ID_PATTERN.test(record.deviceId) ||
    !validText(record.sampleId, 128) ||
    !validDate(record.capturedAt, true) ||
    !validDate(record.processedAt, true) ||
    !validDate(record.receivedAt) ||
    typeof record.simulated !== 'boolean' ||
    !['pass', 'review', 'fail', 'error'].includes(String(record.result)) ||
    ![null, 'CANDIDATES_FOUND', 'NO_CANDIDATES'].includes(
      record.detectorVerdict as null,
    ) ||
    !validCount(record.defectCount) ||
    !validText(algorithm.name, 128) ||
    !validText(algorithm.version, 64) ||
    pixels.unit !== 'pixel' ||
    pixels.physicalUnitsIncluded !== false ||
    !validCount(pixels.fusedCandidateCount) ||
    !validMetric(pixels.majorAxisMaxPx) ||
    !validMetric(pixels.minorAxisMinPx) ||
    !validMetric(pixels.aspectRatioMax)
  )
    throw new Error('Invalid automation summary.');
  if (Buffer.byteLength(JSON.stringify(value), 'utf8') > MAX_EVENT_BYTES)
    throw new Error('Automation summary exceeds the size limit.');
}

/** Whitelist scalar metadata. Never copy notes, parameters, image URLs or bytes. */
export function inspectionAutomationEvent(
  record: InspectionRecord,
): InspectionAutomationEvent {
  const candidates = record.fusedCandidates ?? [];
  const metric = (values: number[], minimum = false): number | null => {
    if (!values.length) return null;
    return minimum ? Math.min(...values) : Math.max(...values);
  };
  const event: InspectionAutomationEvent = {
    schemaVersion: 1,
    eventType: EVENT_TYPE,
    eventId: `${EVENT_TYPE}:${record.id}`,
    record: {
      recordId: record.id,
      sampleId: record.sampleId,
      deviceId: record.deviceId,
      capturedAt: record.capturedAt,
      processedAt: record.processedAt ?? null,
      receivedAt: record.receivedAt,
      simulated: record.simulated,
      result: record.result,
      detectorVerdict: record.detectorVerdict ?? null,
      defectCount: record.defectCount,
      algorithm: {
        name: record.algorithm.name,
        version: record.algorithm.version,
      },
      pixelSummary: {
        unit: 'pixel',
        physicalUnitsIncluded: false,
        fusedCandidateCount: candidates.length,
        majorAxisMaxPx: metric(
          candidates.map((item) => item.measurements.majorAxisPx),
        ),
        minorAxisMinPx: metric(
          candidates.map((item) => item.measurements.minorAxisPx),
          true,
        ),
        aspectRatioMax: metric(
          candidates.map((item) => item.measurements.aspectRatio),
        ),
      },
    },
  };
  validateEvent(event);
  return event;
}

function webhookUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Invalid inspection automation webhook URL.');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const loopback =
    host === 'localhost' ||
    host === '::1' ||
    (isIP(host) === 4 && host.startsWith('127.'));
  if (
    url.username ||
    url.password ||
    value.includes('?') ||
    value.includes('#') ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))
  )
    throw new Error(
      'Automation requires HTTPS, or explicit loopback HTTP, without URL credentials, query or fragment.',
    );
  return url.toString();
}

async function atomicJson(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.tmp-${randomUUID()}`;
  try {
    const file = await open(temporary, 'wx', 0o600);
    try {
      await file.writeFile(`${JSON.stringify(value)}\n`, 'utf8');
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function boundedAck(response: Response): Promise<unknown> {
  const declared = response.headers.get('content-length');
  if (declared && Number(declared) > MAX_ACK_BYTES) {
    await response.body?.cancel();
    throw new Error('invalid_ack');
  }
  if (!response.body) throw new Error('invalid_ack');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      size += item.value.byteLength;
      if (size > MAX_ACK_BYTES) {
        await reader.cancel();
        throw new Error('invalid_ack');
      }
      chunks.push(item.value);
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export class InspectionAutomationQueue {
  private readonly directory: string;
  private readonly url: string;
  private readonly token: string;
  private readonly includeSimulated: boolean;
  private readonly now: () => number;
  private readonly request: typeof globalThis.fetch;
  private ready: Promise<void> | undefined;
  private enqueueTail: Promise<void> = Promise.resolve();
  private dispatching: Promise<InspectionAutomationDispatchSummary> | undefined;

  constructor(options: InspectionAutomationOptions) {
    this.directory = resolve(options.stateDir);
    this.url = webhookUrl(options.webhookUrl);
    if (options.token.length < 32 || /\s/.test(options.token))
      throw new Error(
        'Inspection automation token must have at least 32 non-whitespace characters.',
      );
    this.token = options.token;
    this.includeSimulated = options.includeSimulated ?? false;
    this.now = options.now ?? Date.now;
    this.request = options.fetch ?? globalThis.fetch;
  }

  private ensureDirectory(): Promise<void> {
    this.ready ??= (async () => {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const metadata = await lstat(this.directory);
      if (!metadata.isDirectory() || metadata.isSymbolicLink())
        throw new Error('Automation queue must be a real directory.');
      await chmod(this.directory, 0o700);
    })();
    return this.ready;
  }

  private timestamp(): string {
    return new Date(this.now()).toISOString();
  }

  private path(eventId: string): string {
    return join(this.directory, `${fingerprint(eventId)}.json`);
  }

  private async read(path: string): Promise<QueueEntry> {
    const metadata = await lstat(path);
    if (
      !metadata.isFile() ||
      metadata.isSymbolicLink() ||
      metadata.size > MAX_QUEUE_BYTES
    )
      throw new Error('Invalid automation queue file.');
    const value = exactObject(JSON.parse(await readFile(path, 'utf8')), [
      'queueVersion',
      'event',
      'fingerprint',
      'delivery',
    ]);
    validateEvent(value.event);
    const delivery = exactObject(value.delivery, [
      'status',
      'attempts',
      'updatedAt',
      'nextAttemptAt',
      'lastError',
    ]);
    if (
      value.queueVersion !== 1 ||
      value.fingerprint !== fingerprint(value.event) ||
      !['pending', 'sent', 'rejected', 'suppressed'].includes(
        String(delivery.status),
      ) ||
      !validCount(delivery.attempts) ||
      !validDate(delivery.updatedAt) ||
      !validDate(delivery.nextAttemptAt, true) ||
      !(
        delivery.lastError === null ||
        (typeof delivery.lastError === 'string' &&
          /^http_\d{3}$|^network_error$|^invalid_ack$/.test(delivery.lastError))
      )
    )
      throw new Error('Invalid automation queue envelope.');
    const entry = value as unknown as QueueEntry;
    if (path !== this.path(entry.event.eventId))
      throw new Error('Automation queue filename does not match its event.');
    return entry;
  }

  enqueue(record: InspectionRecord): Promise<void> {
    const event = inspectionAutomationEvent(record);
    const task = this.enqueueTail.then(async () => {
      await this.ensureDirectory();
      const path = this.path(event.eventId);
      let entry: QueueEntry;
      try {
        entry = await this.read(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        entry = {
          queueVersion: 1,
          event,
          fingerprint: fingerprint(event),
          delivery: {
            status:
              event.record.simulated && !this.includeSimulated
                ? 'suppressed'
                : 'pending',
            attempts: 0,
            updatedAt: this.timestamp(),
            nextAttemptAt: null,
            lastError: null,
          },
        };
        await atomicJson(path, entry);
        return;
      }
      if (entry.fingerprint !== fingerprint(event))
        throw new Error(
          'Automation event conflict; original queue file was preserved.',
        );
      // Explicit opt-in plus reconciliation may release previously suppressed demos.
      if (entry.delivery.status === 'suppressed' && this.includeSimulated) {
        entry.delivery.status = 'pending';
        entry.delivery.updatedAt = this.timestamp();
        await atomicJson(path, entry);
      }
    });
    this.enqueueTail = task.catch(() => {});
    return task;
  }

  async reconcile(records: InspectionRecord[]): Promise<void> {
    let failures = 0;
    for (const record of records) {
      try {
        await this.enqueue(record);
      } catch {
        failures += 1;
      }
    }
    if (failures)
      throw new Error(
        `Could not reconcile ${failures} automation event(s); existing files were preserved.`,
      );
  }

  /** Concurrent callers in this instance share one pass; not a cross-process lock. */
  dispatch(): Promise<InspectionAutomationDispatchSummary> {
    if (this.dispatching) return this.dispatching;
    this.dispatching = this.dispatchOnce().finally(() => {
      this.dispatching = undefined;
    });
    return this.dispatching;
  }

  private async dispatchOnce(): Promise<InspectionAutomationDispatchSummary> {
    await this.ensureDirectory();
    const summary = { sent: 0, pending: 0, rejected: 0, skipped: 0 };
    let attempted = 0;
    for (const filename of (await readdir(this.directory)).sort()) {
      if (!/^[a-f0-9]{64}\.json$/.test(filename)) continue;
      const path = join(this.directory, filename);
      let entry: QueueEntry;
      try {
        entry = await this.read(path);
      } catch {
        // Corrupt files are retained, never sent or silently overwritten.
        summary.rejected += 1;
        continue;
      }
      if (
        entry.delivery.status === 'pending' &&
        entry.event.record.simulated &&
        !this.includeSimulated
      ) {
        entry.delivery.status = 'suppressed';
        entry.delivery.updatedAt = this.timestamp();
        await atomicJson(path, entry);
      }
      if (
        entry.delivery.status === 'sent' ||
        entry.delivery.status === 'suppressed'
      ) {
        summary.skipped += 1;
        continue;
      }
      if (entry.delivery.status === 'rejected') {
        summary.rejected += 1;
        continue;
      }
      if (
        attempted >= MAX_BATCH ||
        (entry.delivery.nextAttemptAt !== null &&
          Date.parse(entry.delivery.nextAttemptAt) > this.now())
      ) {
        summary.pending += 1;
        continue;
      }
      attempted += 1;
      entry.delivery.attempts += 1;
      entry.delivery.updatedAt = this.timestamp();
      // Persist intent before network I/O. An interrupted attempt resends the same eventId.
      await atomicJson(path, entry);
      let failure = 'network_error';
      try {
        const response = await this.request(this.url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(entry.event),
          redirect: 'manual',
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        failure = `http_${response.status}`;
        if (response.status >= 200 && response.status < 300) {
          failure = 'invalid_ack';
          const ack = await boundedAck(response);
          if (
            ack &&
            typeof ack === 'object' &&
            !Array.isArray(ack) &&
            (ack as Record<string, unknown>).accepted === true &&
            (ack as Record<string, unknown>).eventId === entry.event.eventId
          ) {
            entry.delivery.status = 'sent';
            entry.delivery.lastError = null;
            entry.delivery.nextAttemptAt = null;
          }
        } else {
          await response.body?.cancel();
          if (
            response.status >= 300 &&
            response.status < 500 &&
            ![408, 425, 429].includes(response.status)
          ) {
            entry.delivery.status = 'rejected';
            entry.delivery.lastError = failure;
            entry.delivery.nextAttemptAt = null;
          }
        }
      } catch {
        // Persist only fixed error codes, never response bodies, URLs or thrown messages.
      }
      if (entry.delivery.status === 'pending') {
        const delay = Math.min(
          300_000,
          1_000 * 2 ** Math.min(entry.delivery.attempts - 1, 9),
        );
        entry.delivery.nextAttemptAt = new Date(
          this.now() + delay,
        ).toISOString();
        entry.delivery.lastError = failure;
      }
      entry.delivery.updatedAt = this.timestamp();
      await atomicJson(path, entry);
      summary[entry.delivery.status] += 1;
    }
    return summary;
  }
}
