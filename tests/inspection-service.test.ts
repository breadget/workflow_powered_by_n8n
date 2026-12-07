import assert from 'node:assert/strict';
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { deflateSync } from 'node:zlib';
import {
  INSPECTION_ARTIFACT_ROLES,
  INSPECTION_DIRECTIONS,
  type InspectionDevice,
  type InspectionRecord,
  type InspectionRecordSummary,
  type InspectionReview,
  type InspectionStatus,
  type InspectionUpload,
} from '../lib/inspection/protocol';
import {
  createInspectionServer,
  createSyntheticInspectionPng,
  type InspectionServer,
} from '../services/inspection/server';

const TOKEN = 'local-inspection-test-token-32-characters-long';
const services: InspectionServer[] = [];
const directories: string[] = [];

async function errorCode(response: Response): Promise<string> {
  return ((await response.json()) as { error: { code: string } }).error.code;
}

async function status(response: Response): Promise<InspectionStatus> {
  return (await response.json()) as InspectionStatus;
}

async function records(response: Response): Promise<InspectionRecordSummary[]> {
  return ((await response.json()) as { records: InspectionRecordSummary[] })
    .records;
}

afterEach(async () => {
  for (const service of services.splice(0)) await service.close();
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

async function start(
  options: {
    stateDir?: string;
    now?: () => number;
    maxBodyBytes?: number;
  } = {},
) {
  const stateDir =
    options.stateDir ?? (await mkdtemp(join(tmpdir(), 'urtoris-inspection-')));
  if (!options.stateDir) directories.push(stateDir);
  const service = await createInspectionServer({
    token: TOKEN,
    stateDir,
    port: 0,
    ...options,
  });
  services.push(service);
  const url = `http://127.0.0.1:${service.port}`;
  return {
    service,
    stateDir,
    url,
    get: (path: string) =>
      fetch(`${url}${path}`, { headers: { Authorization: `Bearer ${TOKEN}` } }),
    post: (path: string, value: unknown) =>
      fetch(`${url}${path}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(value),
      }),
  };
}

function upload(recordId = 'sample-record-1'): InspectionUpload {
  return {
    schemaVersion: 1,
    recordId,
    sampleId: '玻璃样片-001',
    deviceId: 'bench-1',
    capturedAt: '2026-10-24T08:00:00.000Z',
    simulated: false,
    result: 'review',
    algorithm: { name: 'upstream-candidate-detector', version: '0.1.0' },
    parameters: { exposureMs: 12, calibrated: false, threshold: 0.7 },
    defects: [
      {
        id: 'candidate-1',
        direction: 'front',
        kind: 'scratch-candidate',
        confidence: 0.7,
        bbox: { x: 0.25, y: 0.3, width: 0.4, height: 0.2 },
      },
    ],
    images: INSPECTION_DIRECTIONS.map((direction, index) => ({
      direction,
      mimeType: 'image/png',
      dataBase64: createSyntheticInspectionPng(index).toString('base64'),
    })),
    notes: '测试上传；此测试夹具不用于表示真实检测性能。',
  };
}

function uploadV2(recordId = 'fused-record-1'): InspectionUpload {
  const base = upload(recordId);
  return {
    ...base,
    schemaVersion: 2,
    capturedAt: null,
    processedAt: '2026-11-13T08:00:00.000Z',
    detectorVerdict: 'CANDIDATES_FOUND',
    result: 'review',
    defects: [],
    fusedCandidates: [
      {
        id: 'fused-candidate-1',
        coordinateSpace: 'fused',
        kind: 'scratch-candidate',
        confidence: null,
        bbox: { x: 0.25, y: 0.3, width: 0.4, height: 0.2 },
        measurements: {
          majorAxisPx: 70,
          minorAxisPx: 4,
          aspectRatio: 17.5,
          areaPx: 150,
          definition: 'min-area-rectangle-pixel-centres-v1',
        },
      },
    ],
    artifacts: INSPECTION_ARTIFACT_ROLES.map((role, index) => ({
      role,
      mimeType: 'image/png',
      dataBase64: base.images[index].dataBase64,
    })),
  };
}

function fixturePngChunk(kind: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(kind), data]);
  let crc = 0xffffffff;
  for (const byte of body) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++)
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  const result = Buffer.alloc(data.length + 12);
  result.writeUInt32BE(data.length, 0);
  body.copy(result, 4);
  result.writeUInt32BE((crc ^ 0xffffffff) >>> 0, result.length - 4);
  return result;
}

function tinyPng(): string {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(2, 0);
  header.writeUInt32BE(2, 4);
  header[8] = 8;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    fixturePngChunk('IHDR', header),
    fixturePngChunk('IDAT', deflateSync(Buffer.alloc(6))),
    fixturePngChunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
}

async function rawRequest(
  port: number,
  path: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolvePromise, reject) => {
    const client = request(
      {
        host: '127.0.0.1',
        port,
        path,
        headers: { Authorization: `Bearer ${TOKEN}` },
      },
      (response) => {
        const buffers: Buffer[] = [];
        response.on('data', (buffer: Buffer) => buffers.push(buffer));
        response.on('end', () =>
          resolvePromise({
            status: response.statusCode!,
            body: Buffer.concat(buffers).toString('utf8'),
          }),
        );
      },
    );
    client.on('error', reject);
    client.end();
  });
}

describe('v2 fused inspection archives', () => {
  it('preserves unknown capture time, fused geometry and all evidence across restart', async () => {
    const instance = await start();
    const input = uploadV2();
    const response = await instance.post('/v1/records', input);
    assert.equal(response.status, 201, await response.clone().text());
    const { record } = (await response.json()) as { record: InspectionRecord };
    assert.equal(record.schemaVersion, 2);
    assert.equal(record.capturedAt, null);
    assert.equal(record.processedAt, input.processedAt);
    assert.equal(record.result, 'review');
    assert.equal(record.detectorVerdict, 'CANDIDATES_FOUND');
    assert.equal(record.defectCount, 1);
    assert.deepEqual(record.defects, []);
    assert.deepEqual(record.fusedCandidates, input.fusedCandidates);
    assert.equal(record.artifacts?.length, 4);
    assert.equal(JSON.stringify(record).includes('dataBase64'), false);
    assert.equal(JSON.stringify(record).includes(instance.stateDir), false);
    for (const [index, artifact] of record.artifacts!.entries()) {
      assert.equal(
        artifact.url,
        `/api/inspection/records/${record.id}/artifacts/${artifact.role}`,
      );
      assert.equal(artifact.width, 192);
      assert.equal(artifact.height, 192);
      const download = await instance.get(
        `/v1/records/${record.id}/artifacts/${artifact.role}`,
      );
      assert.equal(download.status, 200);
      assert.equal(download.headers.get('Content-Type'), 'image/png');
      assert.deepEqual(
        Buffer.from(await download.arrayBuffer()),
        Buffer.from(input.artifacts![index].dataBase64, 'base64'),
      );
      assert.equal(
        (
          await stat(
            join(
              instance.stateDir,
              'records',
              record.id,
              `artifact-${artifact.role}.png`,
            ),
          )
        ).mode & 0o777,
        0o600,
      );
    }
    const [listed] = await records(await instance.get('/v1/records'));
    assert.equal(listed.capturedAt, null);
    assert.equal(listed.processedAt, input.processedAt);
    assert.equal(listed.defectCount, 1);
    const text = await (
      await instance.get(`/v1/records/${record.id}/report`)
    ).text();
    assert.match(text, /采集时间：未知/);
    assert.match(text, /处理完成时间/);
    assert.match(text, /融合图坐标/);
    assert.match(text, /min-area-rectangle-pixel-centres-v1/);
    assert.match(text, /长轴：70 px/);
    assert.match(text, /未发现候选不等于合格/);
    await instance.service.close();
    services.splice(services.indexOf(instance.service), 1);
    const restarted = await start({ stateDir: instance.stateDir });
    assert.deepEqual(
      await (await restarted.get(`/v1/records/${record.id}`)).json(),
      { record },
    );
    assert.equal((await restarted.post('/v1/records', input)).status, 200);
  });

  it('never converts no candidates into pass and sorts unknown capture records by processing time', async () => {
    const instance = await start();
    const input = {
      ...uploadV2(),
      fusedCandidates: [],
      detectorVerdict: 'NO_CANDIDATES',
    };
    assert.equal((await instance.post('/v1/records', input)).status, 201);
    assert.equal(
      (await instance.post('/v1/records', upload('older-v1'))).status,
      201,
    );
    const list = await records(await instance.get('/v1/records'));
    assert.deepEqual(
      list.map((item) => item.id),
      [input.recordId, 'older-v1'],
    );
    assert.equal(list[0].defectCount, 0);
    assert.equal(list[0].result, 'review');
    const text = await (
      await instance.get(`/v1/records/${input.recordId}/report`)
    ).text();
    assert.match(text, /未发现融合候选；不构成无缺陷或合格结论/);
  });

  it('uses every artifact and fused measurement in stable conflict detection', async () => {
    const instance = await start();
    const input = uploadV2();
    const responses = await Promise.all([
      instance.post('/v1/records', input),
      instance.post('/v1/records', input),
    ]);
    assert.deepEqual(
      responses.map((response) => response.status).sort((a, b) => a - b),
      [200, 201],
    );
    assert.equal(
      (
        await instance.post('/v1/records', {
          ...input,
          images: [...input.images].reverse(),
          artifacts: [...input.artifacts!].reverse(),
        })
      ).status,
      200,
    );
    const artifactChange = structuredClone(input);
    artifactChange.artifacts![0].dataBase64 =
      createSyntheticInspectionPng(3).toString('base64');
    assert.equal(
      (await instance.post('/v1/records', artifactChange)).status,
      409,
    );
    const measurementChange = structuredClone(input);
    measurementChange.fusedCandidates![0].measurements.majorAxisPx += 1;
    assert.equal(
      (await instance.post('/v1/records', measurementChange)).status,
      409,
    );
    assert.deepEqual(await readdir(join(instance.stateDir, 'records')), [
      input.recordId,
    ]);
  });

  it('rejects invalid v2 evidence, candidate semantics and unknown fields without partial archives', async () => {
    const instance = await start();
    const source = uploadV2();
    const candidate = source.fusedCandidates![0];
    const cases: unknown[] = [
      { ...source, result: 'pass' },
      { ...source, result: 'fail' },
      { ...source, processedAt: undefined },
      { ...source, processedAt: '2026-11-13T08:00:00.123456Z' },
      { ...source, processedAt: '2026-02-30T08:00:00.000Z' },
      { ...source, detectorVerdict: 'NO_CANDIDATES' },
      { ...source, fusedCandidates: undefined },
      { ...source, fusedCandidates: [candidate, candidate] },
      { ...source, defects: upload().defects },
      { ...source, fusedCandidates: [{ ...candidate, direction: 'front' }] },
      {
        ...source,
        fusedCandidates: [{ ...candidate, coordinateSpace: 'front' }],
      },
      { ...source, fusedCandidates: [{ ...candidate, confidence: 1.1 }] },
      {
        ...source,
        fusedCandidates: [
          { ...candidate, bbox: { x: 0.9, y: 0, width: 0.2, height: 0.1 } },
        ],
      },
      {
        ...source,
        fusedCandidates: [
          {
            ...candidate,
            measurements: { ...candidate.measurements, areaPx: 1.5 },
          },
        ],
      },
      {
        ...source,
        fusedCandidates: [
          {
            ...candidate,
            measurements: { ...candidate.measurements, majorAxisPx: -1 },
          },
        ],
      },
      {
        ...source,
        fusedCandidates: [
          {
            ...candidate,
            measurements: {
              ...candidate.measurements,
              definition: 'millimetres',
            },
          },
        ],
      },
      { ...source, artifacts: undefined },
      { ...source, artifacts: source.artifacts!.slice(1) },
      {
        ...source,
        artifacts: source.artifacts!.map((item) => ({
          ...item,
          role: 'fused',
        })),
      },
      {
        ...source,
        artifacts: source.artifacts!.map((item) => ({
          ...item,
          mimeType: 'image/jpeg',
        })),
      },
      {
        ...source,
        artifacts: source.artifacts!.map((item) => ({
          ...item,
          dataBase64: 'damaged',
        })),
      },
      { ...source, extra: 'not part of the contract' },
      { ...upload(), capturedAt: null },
      { ...upload(), artifacts: source.artifacts },
    ];
    for (const input of cases) {
      const response = await instance.post('/v1/records', input);
      assert.equal(response.status, 400, JSON.stringify(input).slice(0, 250));
      assert.equal(await errorCode(response), 'INVALID_REQUEST');
    }
    assert.deepEqual(await readdir(join(instance.stateDir, 'records')), []);
  });

  it('refuses damaged persisted artifact bytes after restart and never exposes arbitrary artifact paths', async () => {
    const instance = await start();
    const input = uploadV2();
    assert.equal((await instance.post('/v1/records', input)).status, 201);
    assert.equal(
      (await instance.get(`/v1/records/${input.recordId}/artifacts/unknown`))
        .status,
      404,
    );
    assert.equal(
      (await instance.get(`/v1/records/${input.recordId}/artifacts/front`))
        .status,
      404,
    );
    assert.equal(
      (
        await rawRequest(
          instance.service.port,
          `/v1/records/${input.recordId}/artifacts/%2e%2e`,
        )
      ).status,
      400,
    );
    await instance.service.close();
    services.splice(services.indexOf(instance.service), 1);
    await writeFile(
      join(instance.stateDir, 'records', input.recordId, 'artifact-fused.png'),
      Buffer.from('damaged'),
    );
    await assert.rejects(
      createInspectionServer({
        token: TOKEN,
        stateDir: instance.stateDir,
        port: 0,
      }),
      /unreadable or damaged/,
    );
  });

  it('requires all eight v2 images to share dimensions and rejects oversized individual artifacts', async () => {
    const instance = await start();
    const source = uploadV2();
    for (const field of ['images', 'artifacts'] as const) {
      const changed = structuredClone(source);
      changed[field]![0].dataBase64 = tinyPng();
      const response = await instance.post('/v1/records', changed);
      assert.equal(response.status, 400);
      assert.match(
        ((await response.json()) as { error: { message: string } }).error
          .message,
        /identical dimensions/,
      );
    }
    const oversized = structuredClone(source);
    oversized.artifacts![0].dataBase64 = 'A'.repeat(
      Math.ceil((8 * 1024 * 1024) / 3) * 4 + 4,
    );
    assert.equal((await instance.post('/v1/records', oversized)).status, 400);
    assert.deepEqual(await readdir(join(instance.stateDir, 'records')), []);
  });

  it('keeps the v1 23 MiB raw limit without incorrectly applying it to v2 raw images', async () => {
    const instance = await start();
    const png = createSyntheticInspectionPng(0);
    const padded = Buffer.concat([
      png.subarray(0, -12),
      fixturePngChunk('tEXt', Buffer.alloc(6 * 1024 * 1024, 120)),
      png.subarray(-12),
    ]).toString('base64');
    const legacy = upload('large-legacy');
    legacy.images = legacy.images.map((image) => ({
      ...image,
      dataBase64: padded,
    }));
    assert.equal((await instance.post('/v1/records', legacy)).status, 400);
    const fused = uploadV2('large-fused');
    fused.images = fused.images.map((image) => ({
      ...image,
      dataBase64: padded,
    }));
    const response = await instance.post('/v1/records', fused);
    assert.equal(response.status, 201, await response.clone().text());
  });
});

describe('local optical inspection service', () => {
  it('requires an explicit strong token and never binds a public interface', async () => {
    await assert.rejects(
      createInspectionServer({ token: '', port: 0 }),
      /INSPECTION_TOKEN/,
    );
    await assert.rejects(
      createInspectionServer({ token: ' '.repeat(40), port: 0 }),
      /INSPECTION_TOKEN/,
    );
    await assert.rejects(
      createInspectionServer({
        token: TOKEN,
        port: 0,
        host: '0.0.0.0' as '127.0.0.1',
      }),
      /loopback/,
    );
    const instance = await start();
    assert.equal(instance.service.host, '127.0.0.1');
    assert.equal((await fetch(`${instance.url}/health`)).status, 200);
    for (const path of [
      '/v1/status',
      '/v1/records',
      '/v1/records/test/images/front',
      '/v1/records/test/report',
    ]) {
      const response = await fetch(`${instance.url}${path}`);
      assert.equal(response.status, 401);
      assert.equal(response.headers.get('access-control-allow-origin'), null);
      assert.equal(await errorCode(response), 'UNAUTHORIZED');
    }
    const forbidden = await fetch(`${instance.url}/v1/demo`, {
      method: 'POST',
      body: '{}',
    });
    assert.equal(forbidden.status, 401);
    const wrong = await fetch(`${instance.url}/v1/status`, {
      headers: { Authorization: `Bearer ${'x'.repeat(TOKEN.length)}` },
    });
    assert.equal(wrong.status, 401);
    assert.deepEqual(await (await instance.get('/v1/status')).json(), {
      devices: [],
      recordCount: 0,
    });
  });

  it('stores four matching images and reloads complete records after restart', async () => {
    const instance = await start();
    const input = upload();
    const response = await instance.post('/v1/records', input);
    assert.equal(response.status, 201);
    const { record } = (await response.json()) as { record: InspectionRecord };
    assert.equal(record.id, input.recordId);
    assert.equal(record.defectCount, 1);
    assert.equal(record.images.length, 4);
    assert.equal(JSON.stringify(record).includes('dataBase64'), false);
    assert.equal(JSON.stringify(record).includes(instance.stateDir), false);
    for (const [index, image] of record.images.entries()) {
      assert.deepEqual(
        { width: image.width, height: image.height },
        { width: 192, height: 192 },
      );
      assert.equal(
        image.url,
        `/api/inspection/records/${input.recordId}/images/${image.direction}`,
      );
      const savedImage = await instance.get(
        `/v1/records/${record.id}/images/${image.direction}`,
      );
      assert.equal(savedImage.headers.get('content-type'), 'image/png');
      assert.deepEqual(
        Buffer.from(await savedImage.arrayBuffer()),
        Buffer.from(input.images[index].dataBase64, 'base64'),
      );
    }
    const metadataPath = join(
      instance.stateDir,
      'records',
      input.recordId,
      'record.json',
    );
    const metadata = await readFile(metadataPath, 'utf8');
    assert.equal(metadata.includes(TOKEN), false);
    assert.equal(metadata.includes('dataBase64'), false);
    assert.equal((await stat(metadataPath)).mode & 0o777, 0o600);
    assert.equal(
      (await stat(join(instance.stateDir, 'records', input.recordId))).mode &
        0o777,
      0o700,
    );
    await instance.service.close();
    services.splice(services.indexOf(instance.service), 1);
    const restarted = await start({ stateDir: instance.stateDir });
    assert.deepEqual(
      await (await restarted.get(`/v1/records/${record.id}`)).json(),
      { record },
    );
    assert.equal(
      (await records(await restarted.get('/v1/records')))[0].id,
      record.id,
    );
    assert.deepEqual(await (await restarted.get('/v1/status')).json(), {
      devices: [],
      recordCount: 1,
    });
  });

  it('makes upload retries idempotent, rejects conflicting data, and serializes concurrent retries', async () => {
    const instance = await start();
    const input = upload();
    const results = await Promise.all([
      instance.post('/v1/records', input),
      instance.post('/v1/records', input),
    ]);
    assert.deepEqual(
      results.map((response) => response.status).sort((a, b) => a - b),
      [200, 201],
    );
    const first = await results[0].json();
    const second = await results[1].json();
    assert.deepEqual(first, second);
    const reordered = {
      ...input,
      parameters: { threshold: 0.7, calibrated: false, exposureMs: 12 },
      images: [...input.images].reverse(),
    };
    assert.equal((await instance.post('/v1/records', reordered)).status, 200);
    const conflict = await instance.post('/v1/records', {
      ...input,
      notes: 'changed',
    });
    assert.equal(conflict.status, 409);
    assert.equal(await errorCode(conflict), 'RECORD_CONFLICT');
    assert.equal(
      (await status(await instance.get('/v1/status'))).recordCount,
      1,
    );
    const entries = await readdir(join(instance.stateDir, 'records'));
    assert.deepEqual(entries, [input.recordId]);
  });

  it('rejects incomplete images, mismatched mime types, bad base64 and damaged PNG data', async () => {
    const instance = await start();
    const source = upload();
    const damaged = Buffer.from(source.images[0].dataBase64, 'base64');
    damaged[damaged.length - 1] ^= 1;
    const badImages = [
      source.images.slice(0, 3),
      [source.images[0], source.images[0], source.images[2], source.images[3]],
      source.images.map((image, index) =>
        index ? image : { ...image, mimeType: 'image/jpeg' },
      ),
      source.images.map((image, index) =>
        index ? image : { ...image, dataBase64: 'not base64' },
      ),
      source.images.map((image, index) =>
        index ? image : { ...image, dataBase64: damaged.toString('base64') },
      ),
    ];
    for (const images of badImages) {
      const response = await instance.post('/v1/records', {
        ...source,
        images,
      });
      assert.equal(response.status, 400);
      assert.equal(await errorCode(response), 'INVALID_REQUEST');
    }
    assert.deepEqual(await records(await instance.get('/v1/records')), []);
  });

  it('validates normalized boxes, fields and IDs without creating partial directories', async () => {
    const instance = await start();
    const source = upload();
    const invalidCases: unknown[] = [
      { ...source, recordId: '../escape' },
      { ...source, recordId: 'space name' },
      { ...source, schemaVersion: 2 },
      { ...source, capturedAt: 'tomorrow' },
      { ...source, capturedAt: '2026-02-30T00:00:00.000Z' },
      { ...source, simulated: 'false' },
      { ...source, token: TOKEN },
      { ...source, parameters: { nested: { unsafe: true } } },
      { ...source, defects: [source.defects[0], source.defects[0]] },
      { ...source, defects: [{ ...source.defects[0], confidence: 1.01 }] },
      {
        ...source,
        defects: [
          {
            ...source.defects[0],
            bbox: { x: 0.9, y: 0.1, width: 0.3, height: 0.1 },
          },
        ],
      },
      {
        ...source,
        defects: [
          { ...source.defects[0], bbox: { x: 0, y: 0, width: 0, height: 0.1 } },
        ],
      },
    ];
    for (const input of invalidCases)
      assert.equal((await instance.post('/v1/records', input)).status, 400);
    assert.deepEqual(await readdir(join(instance.stateDir, 'records')), []);
  });

  it('caps declared and streamed bodies, validates JSON and stays available afterwards', async () => {
    const instance = await start({ maxBodyBytes: 1024 });
    const tooLarge = await instance.post('/v1/records', {
      padding: 'a'.repeat(2048),
    });
    assert.equal(tooLarge.status, 413);
    const streamed = await new Promise<number>((resolvePromise, reject) => {
      const client = request(
        {
          host: '127.0.0.1',
          port: instance.service.port,
          path: '/v1/records',
          method: 'POST',
          headers: {
            Authorization: `Bearer ${TOKEN}`,
            'Content-Type': 'application/json',
            'Transfer-Encoding': 'chunked',
          },
        },
        (response) => {
          response.resume();
          response.on('end', () => resolvePromise(response.statusCode!));
        },
      );
      client.on('error', reject);
      client.write('{"data":"');
      client.end(`${'x'.repeat(2048)}"}`);
    });
    assert.equal(streamed, 413);
    const badJson = await fetch(`${instance.url}/v1/records`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: '{',
    });
    assert.equal(badJson.status, 400);
    const wrongMime = await fetch(`${instance.url}/v1/records`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'Content-Type': 'text/plain',
      },
      body: '{}',
    });
    assert.equal(wrongMime.status, 415);
    assert.equal((await instance.get('/v1/status')).status, 200);
  });

  it('tracks only reported devices, marks stale heartbeats offline and distinguishes simulations', async () => {
    let time = Date.parse('2026-10-24T08:00:00.000Z');
    const instance = await start({ now: () => time });
    const heartbeat = {
      deviceId: 'bench-1',
      name: '检测设备 1',
      state: 'idle',
      doorClosed: true,
      carrierSeated: null,
      simulated: false,
    };
    const posted = await instance.post('/v1/heartbeats', heartbeat);
    assert.equal(posted.status, 200);
    assert.equal(
      ((await posted.json()) as { device: InspectionDevice }).device.lastSeenAt,
      new Date(time).toISOString(),
    );
    time += 30_001;
    assert.equal(
      (await status(await instance.get('/v1/status'))).devices[0].state,
      'offline',
    );
    assert.equal(
      (
        await instance.post('/v1/heartbeats', {
          ...heartbeat,
          state: 'capturing',
        })
      ).status,
      200,
    );
    assert.equal(
      (await status(await instance.get('/v1/status'))).devices[0].state,
      'capturing',
    );
    assert.equal(
      (await instance.post('/v1/heartbeats', { ...heartbeat, simulated: true }))
        .status,
      409,
    );
    assert.equal(
      (
        await instance.post('/v1/heartbeats', {
          ...heartbeat,
          deviceId: 'simulated-bench',
          simulated: true,
        })
      ).status,
      200,
    );
    const devices = (await status(await instance.get('/v1/status'))).devices;
    assert.equal(
      devices.filter((device: { simulated: boolean }) => !device.simulated)
        .length,
      1,
    );
    assert.equal(
      devices.filter((device: { simulated: boolean }) => device.simulated)
        .length,
      1,
    );
    assert.equal(
      (
        await instance.post('/v1/heartbeats', {
          ...heartbeat,
          lastSeenAt: '2026-10-25T00:00:00Z',
        })
      ).status,
      400,
    );
  });

  it('creates an explicit synthetic fixture without inventing a connected device and exports an honest report', async () => {
    const instance = await start();
    const response = await instance.post('/v1/demo', { sampleId: '流程演示' });
    assert.equal(response.status, 201);
    const { record } = (await response.json()) as { record: InspectionRecord };
    assert.equal(record.simulated, true);
    assert.equal(record.algorithm.name, 'synthetic-fixture');
    assert.equal(
      record.defects.every((item) => item.confidence === null),
      true,
    );
    assert.equal(record.images.length, 4);
    assert.deepEqual(await (await instance.get('/v1/status')).json(), {
      devices: [],
      recordCount: 1,
    });
    const reportResponse = await instance.get(
      `/v1/records/${record.id}/report`,
    );
    assert.equal(
      reportResponse.headers.get('content-type'),
      'text/markdown; charset=utf-8',
    );
    assert.match(
      reportResponse.headers.get('content-disposition') ?? '',
      /attachment/,
    );
    const report = await reportResponse.text();
    assert.match(report, /合成演示/);
    assert.match(report, /本报告未执行独立图像分析/);
    assert.match(report, /不能换算毫米/);
    assert.equal(report.includes(TOKEN), false);
  });

  it('persists manual reviews independently of the uploaded verdict and protects newer edits', async () => {
    const instance = await start();
    const sample = uploadV2('review-record');
    const created = await instance.post('/v1/records', sample);
    assert.equal(created.status, 201);
    const path = '/v1/records/review-record';
    const first = { decision: 'recheck', note: '复核备注', expectedVersion: 0 };
    const save = await instance.post(`${path}/review`, first);
    assert.equal(save.status, 200);
    const result = (await save.json()) as { review: InspectionReview };
    assert.equal(result.review.version, 1);
    assert.deepEqual(
      await (await instance.post(`${path}/review`, first)).json(),
      result,
    );
    const competing = await Promise.all([
      instance.post(`${path}/review`, {
        ...first,
        decision: 'pass',
        expectedVersion: 1,
      }),
      instance.post(`${path}/review`, {
        ...first,
        decision: 'fail',
        expectedVersion: 1,
      }),
    ]);
    assert.deepEqual(
      competing.map(({ status }) => status).sort((a, b) => a - b),
      [200, 409],
    );
    const winner = (await competing
      .find((response) => response.status === 200)!
      .json()) as { review: InspectionReview };
    assert.equal(winner.review.version, 2);
    assert.equal((await instance.post('/v1/records', sample)).status, 200);
    await instance.service.close();
    services.splice(services.indexOf(instance.service), 1);

    const restarted = await start({ stateDir: instance.stateDir });
    const { record } = (await (await restarted.get(path)).json()) as {
      record: InspectionRecord;
    };
    assert.equal(record.result, 'review');
    assert.deepEqual(record.review, winner.review);
    assert.deepEqual(
      (await records(await restarted.get('/v1/records')))[0].review,
      winner.review,
    );
    assert.match(
      await (await restarted.get(`${path}/report`)).text(),
      /人工复核[\s\S]+复核备注/,
    );
  });

  it('keeps upstream reports distinct from synthetic reports and orders records by capture time', async () => {
    const instance = await start();
    const first = upload('first');
    first.defects = [];
    first.result = 'pass';
    const second = {
      ...upload('second'),
      capturedAt: '2026-10-25T08:00:00.000Z',
    };
    assert.equal((await instance.post('/v1/records', second)).status, 201);
    assert.equal((await instance.post('/v1/records', first)).status, 201);
    assert.deepEqual(
      (await records(await instance.get('/v1/records'))).map((item) => item.id),
      ['second', 'first'],
    );
    const report = await (
      await instance.get('/v1/records/first/report')
    ).text();
    assert.match(report, /判定与缺陷由上传方算法提供/);
    assert.match(report, /无候选缺陷记录/);
    assert.match(report, /尚需人工复核/);
  });

  it('rejects traversal and encoded path segments and reports missing resources truthfully', async () => {
    const instance = await start();
    for (const path of [
      '/v1/records/../secret',
      '/v1/records/%2e%2e/images/front',
      '/v1/records/a%2fb/images/front',
      '/v1/records/a\\b/images/front',
    ]) {
      const response = await rawRequest(instance.service.port, path);
      assert.equal(response.status, 400);
    }
    assert.equal((await instance.get('/v1/records/missing')).status, 404);
    assert.equal(
      (await instance.get('/v1/records/missing/images/front')).status,
      404,
    );
    assert.equal(
      (await instance.get('/v1/records/missing/report')).status,
      404,
    );
    assert.equal((await instance.get('/v1/unknown')).status, 404);
  });

  it('refuses to present damaged persisted records as valid after restart', async () => {
    const instance = await start();
    assert.equal((await instance.post('/v1/records', upload())).status, 201);
    await instance.service.close();
    services.splice(services.indexOf(instance.service), 1);
    await writeFile(
      join(instance.stateDir, 'records', 'sample-record-1', 'front.png'),
      Buffer.from('damaged'),
    );
    await assert.rejects(
      createInspectionServer({
        token: TOKEN,
        stateDir: instance.stateDir,
        port: 0,
      }),
      /unreadable or damaged/,
    );
  });
});
