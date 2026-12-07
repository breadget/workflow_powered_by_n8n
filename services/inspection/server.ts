import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { deflateSync, inflateSync } from 'node:zlib';
import {
  InspectionAutomationQueue,
  type InspectionAutomationOptions,
} from './automation';
import {
  INSPECTION_ARTIFACT_ROLES,
  INSPECTION_DIRECTIONS,
  INSPECTION_REVIEW_DECISIONS,
  INSPECTION_REVIEW_LABELS,
  type InspectionArtifactRole,
  type InspectionDefect,
  type InspectionDevice,
  type InspectionDirection,
  type InspectionHeartbeat,
  type InspectionRecord,
  type InspectionRecordSummary,
  type InspectionReview,
  type InspectionReviewInput,
  type InspectionUpload,
  type InspectionFusedCandidate,
} from '../../lib/inspection/protocol';

export const INSPECTION_MAX_BODY_BYTES = 64 * 1024 * 1024;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 23 * 1024 * 1024;
const MAX_V2_TOTAL_IMAGE_BYTES = 46 * 1024 * 1024;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const DEVICE_STATES = [
  'idle',
  'capturing',
  'analyzing',
  'error',
  'offline',
] as const;
const RESULTS = ['pass', 'review', 'fail', 'error'] as const;

class RequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function invalid(message: string): never {
  throw new RequestError(400, 'INVALID_REQUEST', message);
}

function object(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    invalid(`${field} must be an object.`);
  return value as Record<string, unknown>;
}

function fields(
  value: Record<string, unknown>,
  names: string[],
  field: string,
): void {
  if (Object.keys(value).some((key) => !names.includes(key)))
    invalid(`${field} contains an unsupported field.`);
}

function hasInvalidControl(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if ((code < 32 && ![9, 10, 13].includes(code)) || code === 127) return true;
  }
  return false;
}

function text(
  value: unknown,
  field: string,
  maximum = 128,
  allowEmpty = false,
): string {
  if (
    typeof value !== 'string' ||
    value.length > maximum ||
    (!allowEmpty && !value.trim()) ||
    hasInvalidControl(value)
  ) {
    invalid(
      `${field} must be a valid string of at most ${maximum} characters.`,
    );
  }
  return value;
}

function identifier(value: unknown, field: string): string {
  if (typeof value !== 'string' || !ID_PATTERN.test(value))
    invalid(
      `${field} must contain 1–80 letters, numbers, underscores or hyphens.`,
    );
  return value;
}

function boolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') invalid(`${field} must be boolean.`);
  return value;
}

function nullableBoolean(value: unknown, field: string): boolean | null {
  return value === null ? null : boolean(value, field);
}

function member<T extends string>(
  value: unknown,
  values: readonly T[],
  field: string,
): T {
  if (typeof value !== 'string' || !values.includes(value as T))
    invalid(`${field} is invalid.`);
  return value as T;
}

function direction(value: unknown): InspectionDirection {
  return member(value, INSPECTION_DIRECTIONS, 'direction');
}

function fraction(value: unknown, field: string, positive = false): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > 1 ||
    (positive && value === 0)
  )
    invalid(
      `${field} must be ${positive ? 'greater than 0 and ' : ''}between 0 and 1.`,
    );
  return value;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    return `{${Object.keys(source)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(source[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++)
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function dimensions(
  bytes: Buffer,
  mimeType: string,
): { width: number; height: number } {
  let width = 0;
  let height = 0;
  if (mimeType === 'image/png') {
    if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE))
      invalid('PNG signature does not match mimeType.');
    let offset = 8;
    let chunks = 0;
    let hasData = false;
    let ended = false;
    let depth = 0;
    let color = 0;
    let interlace = 0;
    const compressed: Buffer[] = [];
    while (offset + 12 <= bytes.length) {
      const length = bytes.readUInt32BE(offset);
      if (length > bytes.length - offset - 12)
        invalid('PNG chunk is truncated.');
      const kind = bytes.toString('ascii', offset + 4, offset + 8);
      if (
        crc32(bytes.subarray(offset + 4, offset + 8 + length)) !==
        bytes.readUInt32BE(offset + 8 + length)
      )
        invalid('PNG checksum is invalid.');
      if (chunks === 0 && (kind !== 'IHDR' || length !== 13))
        invalid('PNG header is invalid.');
      if (kind === 'IHDR') {
        if (chunks !== 0) invalid('PNG has duplicate headers.');
        width = bytes.readUInt32BE(offset + 8);
        height = bytes.readUInt32BE(offset + 12);
        depth = bytes[offset + 16];
        color = bytes[offset + 17];
        interlace = bytes[offset + 20];
        const depths: Record<number, number[]> = {
          0: [1, 2, 4, 8, 16],
          2: [8, 16],
          3: [1, 2, 4, 8],
          4: [8, 16],
          6: [8, 16],
        };
        if (
          !depths[color]?.includes(depth) ||
          bytes[offset + 18] !== 0 ||
          bytes[offset + 19] !== 0 ||
          bytes[offset + 20] > 1
        )
          invalid('PNG header format is invalid.');
      }
      if (kind === 'IDAT') {
        hasData = true;
        compressed.push(bytes.subarray(offset + 8, offset + 8 + length));
      }
      offset += length + 12;
      chunks++;
      if (kind === 'IEND') {
        if (length !== 0 || offset !== bytes.length)
          invalid('PNG ending is invalid.');
        ended = true;
        break;
      }
    }
    if (!hasData || !ended) invalid('PNG is missing image data or its ending.');
    if (
      width < 1 ||
      height < 1 ||
      width > 16384 ||
      height > 16384 ||
      width * height > 40_000_000
    )
      invalid('PNG dimensions are invalid.');
    const channels: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
    const passes = interlace
      ? [
          [0, 0, 8, 8],
          [4, 0, 8, 8],
          [0, 4, 4, 8],
          [2, 0, 4, 4],
          [0, 2, 2, 4],
          [1, 0, 2, 2],
          [0, 1, 1, 2],
        ]
      : [[0, 0, 1, 1]];
    const rows = passes.map(([x, y, stepX, stepY]) => {
      const columns = Math.max(0, Math.ceil((width - x) / stepX));
      const count = columns ? Math.max(0, Math.ceil((height - y) / stepY)) : 0;
      return {
        count,
        bytes: Math.ceil((columns * channels[color] * depth) / 8) + 1,
      };
    });
    const expected = rows.reduce(
      (total, row) => total + row.count * row.bytes,
      0,
    );
    if (expected > 128 * 1024 * 1024)
      invalid('PNG decompressed data exceeds 128 MiB.');
    let decoded: Buffer;
    try {
      decoded = inflateSync(Buffer.concat(compressed), {
        maxOutputLength: expected + 1,
      });
    } catch {
      invalid('PNG compressed image data is invalid.');
    }
    if (decoded.length !== expected)
      invalid('PNG scanline data has the wrong length.');
    let rowOffset = 0;
    for (const row of rows) {
      for (let y = 0; y < row.count; y++) {
        if (decoded[rowOffset] > 4) invalid('PNG scanline filter is invalid.');
        rowOffset += row.bytes;
      }
    }
  } else {
    if (
      bytes.length < 4 ||
      bytes.readUInt16BE(0) !== 0xffd8 ||
      bytes.readUInt16BE(bytes.length - 2) !== 0xffd9
    )
      invalid('JPEG signature does not match mimeType.');
    let offset = 2;
    let hasScan = false;
    while (offset + 4 <= bytes.length) {
      if (bytes[offset] !== 0xff) invalid('JPEG segment marker is invalid.');
      while (bytes[offset] === 0xff) offset++;
      const marker = bytes[offset++];
      if (marker === 0xd9) break;
      if (
        marker === 0xd8 ||
        marker === 0x01 ||
        (marker >= 0xd0 && marker <= 0xd7)
      )
        continue;
      if (offset + 2 > bytes.length) invalid('JPEG segment is truncated.');
      const length = bytes.readUInt16BE(offset);
      if (length < 2 || offset + length > bytes.length)
        invalid('JPEG segment is truncated.');
      if (
        [
          0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd,
          0xce, 0xcf,
        ].includes(marker)
      ) {
        if (length < 8) invalid('JPEG frame is invalid.');
        height = bytes.readUInt16BE(offset + 3);
        width = bytes.readUInt16BE(offset + 5);
      }
      if (marker === 0xda) {
        hasScan = true;
        break;
      }
      offset += length;
    }
    if (!hasScan) invalid('JPEG is missing scan data.');
  }
  if (
    width < 1 ||
    height < 1 ||
    width > 16384 ||
    height > 16384 ||
    width * height > 40_000_000
  )
    invalid(
      'Image dimensions must be between 1 and 16384 pixels and at most 40 megapixels.',
    );
  return { width, height };
}

interface ParsedUpload {
  upload: InspectionUpload;
  images: Array<{
    direction: InspectionDirection;
    mimeType: 'image/png' | 'image/jpeg';
    bytes: Buffer;
    width: number;
    height: number;
  }>;
  artifacts: Array<{
    role: InspectionArtifactRole;
    mimeType: 'image/png';
    bytes: Buffer;
    width: number;
    height: number;
  }>;
  fingerprint: string;
}

function timestamp(value: unknown, field: string): string {
  const input = text(value, field, 40);
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(
      input,
    ) ||
    !Number.isFinite(Date.parse(input))
  )
    invalid(
      `${field} must be an ISO timestamp including timezone and at most milliseconds.`,
    );
  const year = Number(input.slice(0, 4));
  const month = Number(input.slice(5, 7));
  const day = Number(input.slice(8, 10));
  const daysInMonth = [
    31,
    year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ];
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth[month - 1] ||
    Number(input.slice(11, 13)) > 23
  )
    invalid(`${field} contains an invalid calendar date or time.`);
  return new Date(input).toISOString();
}

function normalizedBox(value: unknown): InspectionDefect['bbox'] {
  const box = object(value, 'bbox');
  fields(box, ['x', 'y', 'width', 'height'], 'bbox');
  const result = {
    x: fraction(box.x, 'bbox.x'),
    y: fraction(box.y, 'bbox.y'),
    width: fraction(box.width, 'bbox.width', true),
    height: fraction(box.height, 'bbox.height', true),
  };
  if (
    result.x + result.width > 1 + Number.EPSILON ||
    result.y + result.height > 1 + Number.EPSILON
  )
    invalid('bbox must fit inside the image.');
  return result;
}

function nonnegative(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
    invalid(`${field} must be a nonnegative finite number.`);
  return value;
}

function fusedCandidates(value: unknown): InspectionFusedCandidate[] {
  if (!Array.isArray(value) || value.length > 1000)
    invalid('fusedCandidates must be an array of at most 1000 entries.');
  const seen = new Set<string>();
  return value.map((input) => {
    const item = object(input, 'fusedCandidate');
    fields(
      item,
      ['id', 'coordinateSpace', 'kind', 'confidence', 'bbox', 'measurements'],
      'fusedCandidate',
    );
    const id = identifier(item.id, 'fusedCandidate.id');
    if (seen.has(id)) invalid('Fused candidate IDs must be unique.');
    seen.add(id);
    if (item.coordinateSpace !== 'fused' || item.kind !== 'scratch-candidate')
      invalid(
        'Fused candidates must use fused coordinates and scratch-candidate kind.',
      );
    const measurement = object(item.measurements, 'measurements');
    fields(
      measurement,
      ['majorAxisPx', 'minorAxisPx', 'aspectRatio', 'areaPx', 'definition'],
      'measurements',
    );
    const majorAxisPx = nonnegative(measurement.majorAxisPx, 'majorAxisPx');
    const minorAxisPx = nonnegative(measurement.minorAxisPx, 'minorAxisPx');
    const aspectRatio = nonnegative(measurement.aspectRatio, 'aspectRatio');
    const areaPx = nonnegative(measurement.areaPx, 'areaPx');
    if (
      majorAxisPx < minorAxisPx ||
      aspectRatio < 1 ||
      !Number.isInteger(areaPx) ||
      areaPx < 1
    )
      invalid(
        'Pixel measurements require major >= minor, aspectRatio >= 1 and a positive integer area.',
      );
    if (measurement.definition !== 'min-area-rectangle-pixel-centres-v1')
      invalid('Unsupported pixel measurement definition.');
    return {
      id,
      coordinateSpace: 'fused',
      kind: 'scratch-candidate',
      confidence:
        item.confidence === null
          ? null
          : fraction(item.confidence, 'confidence'),
      bbox: normalizedBox(item.bbox),
      measurements: {
        majorAxisPx,
        minorAxisPx,
        aspectRatio,
        areaPx,
        definition: 'min-area-rectangle-pixel-centres-v1',
      },
    };
  });
}

function parseUpload(value: unknown): ParsedUpload {
  const source = object(value, 'record');
  if (source.schemaVersion !== 1 && source.schemaVersion !== 2)
    invalid('schemaVersion must be 1 or 2.');
  const version = source.schemaVersion;
  fields(
    source,
    [
      'schemaVersion',
      'recordId',
      'sampleId',
      'deviceId',
      'capturedAt',
      'simulated',
      'result',
      'algorithm',
      'parameters',
      'defects',
      'images',
      'notes',
      ...(version === 2
        ? ['processedAt', 'detectorVerdict', 'fusedCandidates', 'artifacts']
        : []),
    ],
    'record',
  );
  const recordId = identifier(source.recordId, 'recordId');
  const sampleId = text(source.sampleId, 'sampleId');
  const deviceId = identifier(source.deviceId, 'deviceId');
  const capturedAt =
    version === 2 && source.capturedAt === null
      ? null
      : timestamp(source.capturedAt, 'capturedAt');
  const algorithmInput = object(source.algorithm, 'algorithm');
  fields(algorithmInput, ['name', 'version'], 'algorithm');
  const algorithm = {
    name: text(algorithmInput.name, 'algorithm.name'),
    version: text(algorithmInput.version, 'algorithm.version', 64),
  };
  const parameterInput = object(source.parameters, 'parameters');
  if (Object.keys(parameterInput).length > 64)
    invalid('At most 64 parameters are allowed.');
  const parameters: InspectionUpload['parameters'] = Object.create(null);
  for (const key of Object.keys(parameterInput).sort()) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(key))
      invalid('Parameter key is invalid.');
    const item = parameterInput[key];
    if (typeof item === 'string')
      parameters[key] = text(item, `parameters.${key}`, 500, true);
    else if (
      item === null ||
      typeof item === 'boolean' ||
      (typeof item === 'number' && Number.isFinite(item))
    )
      parameters[key] = item;
    else invalid('Parameter values must be finite primitive values.');
  }
  if (!Array.isArray(source.defects) || source.defects.length > 1000)
    invalid('defects must be an array of at most 1000 entries.');
  if (version === 2 && source.defects.length !== 0)
    invalid(
      'v2 defects must be empty; use fusedCandidates without inventing a light direction.',
    );
  const seenDefects = new Set<string>();
  const defects: InspectionDefect[] = source.defects.map((input, index) => {
    const defect = object(input, `defects[${index}]`);
    fields(defect, ['id', 'direction', 'kind', 'confidence', 'bbox'], 'defect');
    const id = identifier(defect.id, 'defect.id');
    if (seenDefects.has(id)) invalid('Defect IDs must be unique.');
    seenDefects.add(id);
    const box = object(defect.bbox, 'bbox');
    fields(box, ['x', 'y', 'width', 'height'], 'bbox');
    const bbox = {
      x: fraction(box.x, 'bbox.x'),
      y: fraction(box.y, 'bbox.y'),
      width: fraction(box.width, 'bbox.width', true),
      height: fraction(box.height, 'bbox.height', true),
    };
    if (
      bbox.x + bbox.width > 1 + Number.EPSILON ||
      bbox.y + bbox.height > 1 + Number.EPSILON
    )
      invalid('bbox must fit inside the image.');
    return {
      id,
      direction: direction(defect.direction),
      kind: text(defect.kind, 'defect.kind', 80),
      confidence:
        defect.confidence === null
          ? null
          : fraction(defect.confidence, 'confidence'),
      bbox,
    };
  });
  if (!Array.isArray(source.images) || source.images.length !== 4)
    invalid('Exactly four directional images are required.');
  const seenDirections = new Set<InspectionDirection>();
  let totalBytes = 0;
  const totalLimit =
    version === 2 ? MAX_V2_TOTAL_IMAGE_BYTES : MAX_TOTAL_IMAGE_BYTES;
  const images = source.images
    .map((input) => {
      const image = object(input, 'image');
      fields(image, ['direction', 'mimeType', 'dataBase64'], 'image');
      const imageDirection = direction(image.direction);
      if (seenDirections.has(imageDirection))
        invalid('Each image direction must occur exactly once.');
      seenDirections.add(imageDirection);
      const mimeType = member(
        image.mimeType,
        ['image/png', 'image/jpeg'] as const,
        'mimeType',
      );
      const encoded = image.dataBase64;
      if (
        typeof encoded !== 'string' ||
        encoded.length === 0 ||
        encoded.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 ||
        encoded.length % 4 !== 0 ||
        !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)
      )
        invalid('Image must use canonical base64 and fit within 8 MiB.');
      const bytes = Buffer.from(encoded, 'base64');
      if (
        bytes.length > MAX_IMAGE_BYTES ||
        bytes.toString('base64') !== encoded
      )
        invalid('Image base64 is invalid or too large.');
      totalBytes += bytes.length;
      if (totalBytes > totalLimit)
        invalid(`Combined images exceed ${version === 2 ? 46 : 23} MiB.`);
      return {
        direction: imageDirection,
        mimeType,
        bytes,
        ...dimensions(bytes, mimeType),
      };
    })
    .sort(
      (a, b) =>
        INSPECTION_DIRECTIONS.indexOf(a.direction) -
        INSPECTION_DIRECTIONS.indexOf(b.direction),
    );
  const artifacts: ParsedUpload['artifacts'] = [];
  let candidates: InspectionFusedCandidate[] = [];
  let processedAt: string | undefined;
  let detectorVerdict: InspectionUpload['detectorVerdict'];
  if (version === 2) {
    if (source.result !== 'review')
      invalid(
        'v2 result must remain review; candidate detection is not a quality grade.',
      );
    processedAt = timestamp(source.processedAt, 'processedAt');
    detectorVerdict = member(
      source.detectorVerdict,
      ['CANDIDATES_FOUND', 'NO_CANDIDATES'] as const,
      'detectorVerdict',
    );
    candidates = fusedCandidates(source.fusedCandidates);
    if (candidates.length > 0 !== (detectorVerdict === 'CANDIDATES_FOUND'))
      invalid('detectorVerdict must agree with the fused candidate count.');
    if (!Array.isArray(source.artifacts) || source.artifacts.length !== 4)
      invalid('Exactly four artifacts are required.');
    const roles = new Set<InspectionArtifactRole>();
    for (const input of source.artifacts) {
      const artifact = object(input, 'artifact');
      fields(artifact, ['role', 'mimeType', 'dataBase64'], 'artifact');
      const role = member(
        artifact.role,
        INSPECTION_ARTIFACT_ROLES,
        'artifact.role',
      );
      if (roles.has(role))
        invalid('Each artifact role must occur exactly once.');
      roles.add(role);
      if (artifact.mimeType !== 'image/png')
        invalid('Artifacts must be PNG images.');
      const encoded = artifact.dataBase64;
      if (
        typeof encoded !== 'string' ||
        encoded.length === 0 ||
        encoded.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 ||
        encoded.length % 4 !== 0 ||
        !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)
      )
        invalid('Artifact must use canonical base64 and fit within 8 MiB.');
      const bytes = Buffer.from(encoded, 'base64');
      if (
        bytes.length > MAX_IMAGE_BYTES ||
        bytes.toString('base64') !== encoded
      )
        invalid('Artifact base64 is invalid or too large.');
      totalBytes += bytes.length;
      if (totalBytes > totalLimit)
        invalid('Combined raw images and artifacts exceed 46 MiB.');
      artifacts.push({
        role,
        mimeType: 'image/png',
        bytes,
        ...dimensions(bytes, 'image/png'),
      });
    }
    artifacts.sort(
      (a, b) =>
        INSPECTION_ARTIFACT_ROLES.indexOf(a.role) -
        INSPECTION_ARTIFACT_ROLES.indexOf(b.role),
    );
    if (
      [...images, ...artifacts].some(
        (image) =>
          image.width !== images[0].width || image.height !== images[0].height,
      )
    )
      invalid(
        'All v2 raw images and artifacts must have identical dimensions.',
      );
  }
  const upload: InspectionUpload = {
    schemaVersion: version,
    recordId,
    sampleId,
    deviceId,
    capturedAt,
    simulated: boolean(source.simulated, 'simulated'),
    result: member(source.result, RESULTS, 'result'),
    algorithm,
    parameters,
    defects,
    images: images.map((item) => ({
      direction: item.direction,
      mimeType: item.mimeType,
      dataBase64: item.bytes.toString('base64'),
    })),
    notes: text(source.notes, 'notes', 4000, true),
    ...(version === 2
      ? {
          processedAt,
          detectorVerdict,
          fusedCandidates: candidates,
          artifacts: artifacts.map((item) => ({
            role: item.role,
            mimeType: item.mimeType,
            dataBase64: item.bytes.toString('base64'),
          })),
        }
      : {}),
  };
  const fingerprint = createHash('sha256')
    .update(
      canonical({
        ...upload,
        images: images.map(
          ({ direction: imageDirection, mimeType, bytes }) => ({
            direction: imageDirection,
            mimeType,
            hash: createHash('sha256').update(bytes).digest('hex'),
          }),
        ),
        ...(version === 2
          ? {
              artifacts: artifacts.map(({ role, mimeType, bytes }) => ({
                role,
                mimeType,
                hash: createHash('sha256').update(bytes).digest('hex'),
              })),
            }
          : {}),
      }),
    )
    .digest('hex');
  return { upload, images, artifacts, fingerprint };
}

function parseHeartbeat(value: unknown): InspectionHeartbeat {
  const source = object(value, 'heartbeat');
  fields(
    source,
    [
      'deviceId',
      'name',
      'state',
      'doorClosed',
      'carrierSeated',
      'simulated',
      'cameraConnected',
      'lightControllerConnected',
    ],
    'heartbeat',
  );
  return {
    deviceId: identifier(source.deviceId, 'deviceId'),
    name: text(source.name, 'name'),
    state: member(source.state, DEVICE_STATES, 'state'),
    doorClosed: nullableBoolean(source.doorClosed, 'doorClosed'),
    carrierSeated: nullableBoolean(source.carrierSeated, 'carrierSeated'),
    simulated: boolean(source.simulated, 'simulated'),
    ...(source.cameraConnected === undefined
      ? {}
      : {
          cameraConnected: nullableBoolean(
            source.cameraConnected,
            'cameraConnected',
          ),
        }),
    ...(source.lightControllerConnected === undefined
      ? {}
      : {
          lightControllerConnected: nullableBoolean(
            source.lightControllerConnected,
            'lightControllerConnected',
          ),
        }),
  };
}

function reviewFields(source: Record<string, unknown>) {
  return {
    decision: member(source.decision, INSPECTION_REVIEW_DECISIONS, 'decision'),
    note: text(source.note, 'note', 1000, true).trim(),
  };
}

function reviewVersion(value: unknown, minimum: number): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < minimum ||
    value >= Number.MAX_SAFE_INTEGER
  )
    invalid('Invalid review version.');
  return value;
}

function parseReview(value: unknown): InspectionReviewInput {
  const source = object(value, 'review');
  fields(source, ['decision', 'note', 'expectedVersion'], 'review');
  return {
    ...reviewFields(source),
    expectedVersion: reviewVersion(source.expectedVersion, 0),
  };
}

function parseStoredReview(value: unknown): InspectionReview {
  const source = object(value, 'review');
  fields(source, ['decision', 'note', 'reviewedAt', 'version'], 'review');
  return {
    ...reviewFields(source),
    reviewedAt: timestamp(source.reviewedAt, 'reviewedAt'),
    version: reviewVersion(source.version, 1),
  };
}

function summary(record: InspectionRecord): InspectionRecordSummary {
  const {
    id,
    sampleId,
    deviceId,
    capturedAt,
    receivedAt,
    simulated,
    result,
    defectCount,
    algorithm,
    review,
  } = record;
  return {
    id,
    sampleId,
    deviceId,
    capturedAt,
    receivedAt,
    simulated,
    result,
    defectCount,
    algorithm,
    ...(review ? { review } : {}),
    ...(record.schemaVersion === 2
      ? {
          processedAt: record.processedAt,
          detectorVerdict: record.detectorVerdict,
        }
      : {}),
  };
}

function json(response: ServerResponse, status: number, value: unknown): void {
  const bytes = Buffer.from(`${JSON.stringify(value)}\n`);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': bytes.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(bytes);
}

async function readJson(
  request: IncomingMessage,
  maximum: number,
  allowEmpty = false,
): Promise<unknown> {
  const contentLength = request.headers['content-length'];
  if (
    contentLength !== undefined &&
    (!/^\d+$/.test(contentLength) || Number(contentLength) > maximum)
  ) {
    request.resume();
    throw new RequestError(
      413,
      'BODY_TOO_LARGE',
      `Request body exceeds ${maximum} bytes.`,
    );
  }
  if (
    (request.headers['content-type'] ?? '')
      .split(';')[0]
      .trim()
      .toLowerCase() !== 'application/json' &&
    !(allowEmpty && contentLength === '0')
  ) {
    request.resume();
    throw new RequestError(
      415,
      'UNSUPPORTED_MEDIA_TYPE',
      'Use application/json.',
    );
  }
  const chunks: Buffer[] = [];
  let length = 0;
  // Event listeners preserve the socket so a streamed oversized body receives a useful 413.
  const bytes = await new Promise<Buffer>((resolvePromise, reject) => {
    let rejected = false;
    request.on('data', (input: Buffer) => {
      if (rejected) return;
      length += input.length;
      if (length > maximum) {
        rejected = true;
        chunks.length = 0;
        reject(
          new RequestError(
            413,
            'BODY_TOO_LARGE',
            `Request body exceeds ${maximum} bytes.`,
          ),
        );
      } else chunks.push(input);
    });
    request.on('end', () => {
      if (!rejected) resolvePromise(Buffer.concat(chunks, length));
    });
    request.on('error', reject);
    request.on('aborted', () =>
      reject(new RequestError(400, 'ABORTED', 'Request was interrupted.')),
    );
  });
  if (bytes.length === 0 && allowEmpty) return {};
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    invalid('Request body must be valid JSON.');
  }
}

async function privateDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new Error('Inspection state directory must be a real directory.');
  await chmod(path, 0o700);
}

interface SavedRecord {
  record: InspectionRecord;
  fingerprint: string;
  review?: InspectionReview;
}

class InspectionStore {
  readonly records = new Map<string, SavedRecord>();
  private writes: Promise<unknown> = Promise.resolve();
  constructor(
    readonly directory: string,
    readonly now: () => number,
  ) {}

  async initialize(): Promise<void> {
    await privateDirectory(this.directory);
    const entries = await readdir(this.directory, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith('.pending-')) {
        await rm(join(this.directory, entry.name), {
          recursive: true,
          force: true,
        });
        continue;
      }
      if (!entry.isDirectory() || !ID_PATTERN.test(entry.name))
        throw new Error('Inspection state contains an unexpected entry.');
      try {
        const path = join(this.directory, entry.name);
        await privateDirectory(path);
        const metadata = await lstat(join(path, 'record.json'));
        if (
          !metadata.isFile() ||
          metadata.isSymbolicLink() ||
          metadata.size > 2 * 1024 * 1024
        )
          throw new Error('Invalid saved metadata.');
        const saved = JSON.parse(
          await readFile(join(path, 'record.json'), 'utf8'),
        ) as SavedRecord;
        if (
          !saved.record ||
          saved.record.id !== entry.name ||
          !/^[a-f0-9]{64}$/.test(saved.fingerprint)
        )
          throw new Error('Invalid saved record.');
        const upload = {
          schemaVersion: saved.record.schemaVersion,
          recordId: saved.record.id,
          sampleId: saved.record.sampleId,
          deviceId: saved.record.deviceId,
          capturedAt: saved.record.capturedAt,
          simulated: saved.record.simulated,
          result: saved.record.result,
          algorithm: saved.record.algorithm,
          parameters: saved.record.parameters,
          defects: saved.record.defects,
          notes: saved.record.notes,
          ...(saved.record.schemaVersion === 2
            ? {
                processedAt: saved.record.processedAt,
                detectorVerdict: saved.record.detectorVerdict,
                fusedCandidates: saved.record.fusedCandidates,
                artifacts: await Promise.all(
                  INSPECTION_ARTIFACT_ROLES.map(async (role) => {
                    const artifact = saved.record.artifacts?.find(
                      (item) => item.role === role,
                    );
                    if (!artifact) throw new Error('Missing saved artifact.');
                    const file = join(path, `artifact-${role}.png`);
                    const stat = await lstat(file);
                    if (
                      !stat.isFile() ||
                      stat.isSymbolicLink() ||
                      stat.size > MAX_IMAGE_BYTES
                    )
                      throw new Error('Invalid saved artifact.');
                    await chmod(file, 0o600);
                    return {
                      role,
                      mimeType: artifact.mimeType,
                      dataBase64: (await readFile(file)).toString('base64'),
                    };
                  }),
                ),
              }
            : {}),
          images: await Promise.all(
            INSPECTION_DIRECTIONS.map(async (item) => {
              const image = saved.record.images.find(
                (candidate) => candidate.direction === item,
              );
              if (!image) throw new Error('Missing image.');
              const file = join(
                path,
                `${item}.${image.mimeType === 'image/png' ? 'png' : 'jpg'}`,
              );
              const stat = await lstat(file);
              if (
                !stat.isFile() ||
                stat.isSymbolicLink() ||
                stat.size > MAX_IMAGE_BYTES
              )
                throw new Error('Invalid saved image.');
              await chmod(file, 0o600);
              return {
                direction: item,
                mimeType: image.mimeType,
                dataBase64: (await readFile(file)).toString('base64'),
              };
            }),
          ),
        };
        const parsed = parseUpload(upload);
        if (
          parsed.fingerprint !== saved.fingerprint ||
          !Number.isFinite(Date.parse(saved.record.receivedAt)) ||
          saved.record.defectCount !==
            (parsed.upload.schemaVersion === 2
              ? parsed.upload.fusedCandidates!.length
              : parsed.upload.defects.length)
        )
          throw new Error('Saved record integrity check failed.');
        const clean = this.makeRecord(parsed, saved.record.receivedAt);
        if (canonical(clean) !== canonical(saved.record))
          throw new Error('Unexpected saved record fields.');
        await chmod(join(path, 'record.json'), 0o600);
        this.records.set(entry.name, {
          record: clean,
          fingerprint: parsed.fingerprint,
          ...(saved.review === undefined
            ? {}
            : { review: parseStoredReview(saved.review) }),
        });
      } catch {
        throw new Error(
          `Inspection record ${entry.name} is unreadable or damaged; restore it before starting.`,
        );
      }
    }
  }

  private makeRecord(
    parsed: ParsedUpload,
    receivedAt: string,
  ): InspectionRecord {
    const { upload } = parsed;
    return {
      id: upload.recordId,
      schemaVersion: upload.schemaVersion,
      sampleId: upload.sampleId,
      deviceId: upload.deviceId,
      capturedAt: upload.capturedAt,
      receivedAt,
      simulated: upload.simulated,
      result: upload.result,
      defectCount:
        upload.schemaVersion === 2
          ? upload.fusedCandidates!.length
          : upload.defects.length,
      algorithm: upload.algorithm,
      parameters: upload.parameters,
      defects: upload.defects,
      notes: upload.notes,
      images: parsed.images.map(
        ({ direction: item, mimeType, width, height }) => ({
          direction: item,
          mimeType,
          width,
          height,
          url: `/api/inspection/records/${upload.recordId}/images/${item}`,
        }),
      ),
      ...(upload.schemaVersion === 2
        ? {
            processedAt: upload.processedAt,
            detectorVerdict: upload.detectorVerdict,
            fusedCandidates: upload.fusedCandidates,
            artifacts: parsed.artifacts.map(
              ({ role, mimeType, width, height }) => ({
                role,
                mimeType,
                width,
                height,
                url: `/api/inspection/records/${upload.recordId}/artifacts/${role}`,
              }),
            ),
          }
        : {}),
    };
  }

  save(
    parsed: ParsedUpload,
  ): Promise<{ record: InspectionRecord; created: boolean }> {
    const operation = this.writes.then(async () => {
      const old = this.records.get(parsed.upload.recordId);
      if (old) {
        if (old.fingerprint !== parsed.fingerprint)
          throw new RequestError(
            409,
            'RECORD_CONFLICT',
            'recordId already exists with different content.',
          );
        return { record: old.record, created: false };
      }
      const record = this.makeRecord(
        parsed,
        new Date(this.now()).toISOString(),
      );
      const temporary = join(this.directory, `.pending-${randomUUID()}`);
      await mkdir(temporary, { mode: 0o700 });
      try {
        for (const item of parsed.images) {
          await writeFile(
            join(
              temporary,
              `${item.direction}.${item.mimeType === 'image/png' ? 'png' : 'jpg'}`,
            ),
            item.bytes,
            { mode: 0o600, flag: 'wx' },
          );
        }
        for (const artifact of parsed.artifacts) {
          await writeFile(
            join(temporary, `artifact-${artifact.role}.png`),
            artifact.bytes,
            { mode: 0o600, flag: 'wx' },
          );
        }
        await writeFile(
          join(temporary, 'record.json'),
          `${JSON.stringify({ record, fingerprint: parsed.fingerprint })}\n`,
          { mode: 0o600, flag: 'wx' },
        );
        await rename(temporary, join(this.directory, record.id));
        this.records.set(record.id, {
          record,
          fingerprint: parsed.fingerprint,
        });
        return { record, created: true };
      } catch (error) {
        await rm(temporary, { force: true, recursive: true });
        throw error;
      }
    });
    this.writes = operation.catch(() => undefined);
    return operation;
  }

  get(id: string): InspectionRecord | undefined {
    const saved = this.records.get(id);
    if (!saved) return;
    return saved.review
      ? { ...saved.record, review: saved.review }
      : saved.record;
  }

  list(): InspectionRecordSummary[] {
    return [...this.records.values()].map(({ record, review }) =>
      summary(review ? { ...record, review } : record),
    );
  }

  saveReview(
    id: string,
    input: InspectionReviewInput,
  ): Promise<InspectionReview> {
    const operation = this.writes.then(async () => {
      const saved = this.records.get(id);
      if (!saved) throw new RequestError(404, 'NOT_FOUND', '检测记录不存在。');
      const previous = saved.review;
      if (previous?.decision === input.decision && previous.note === input.note)
        return previous;
      if (input.expectedVersion !== (previous?.version ?? 0))
        throw new RequestError(
          409,
          'REVIEW_CONFLICT',
          '复核结论已更新，请重新读取记录后保存。',
        );
      const review: InspectionReview = {
        decision: input.decision,
        note: input.note,
        reviewedAt: new Date(this.now()).toISOString(),
        version: input.expectedVersion + 1,
      };
      const updated: SavedRecord = { ...saved, review };
      const directory = join(this.directory, id);
      const temporary = join(directory, `.review-${randomUUID()}`);
      try {
        await writeFile(temporary, `${JSON.stringify(updated)}\n`, {
          mode: 0o600,
          flag: 'wx',
        });
        await rename(temporary, join(directory, 'record.json'));
      } catch (error) {
        await rm(temporary, { force: true });
        throw error;
      }
      this.records.set(id, updated);
      return review;
    });
    this.writes = operation.catch(() => undefined);
    return operation;
  }

  async image(
    record: InspectionRecord,
    item: InspectionDirection,
  ): Promise<Buffer> {
    const image = record.images.find(
      (candidate) => candidate.direction === item,
    );
    if (!image)
      throw new RequestError(404, 'NOT_FOUND', 'Image was not found.');
    const file = join(
      this.directory,
      record.id,
      `${item}.${image.mimeType === 'image/png' ? 'png' : 'jpg'}`,
    );
    const stat = await lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_IMAGE_BYTES)
      throw new Error('Saved image is unavailable.');
    return readFile(file);
  }

  async artifact(
    record: InspectionRecord,
    role: InspectionArtifactRole,
  ): Promise<Buffer> {
    if (!record.artifacts?.some((item) => item.role === role))
      throw new RequestError(404, 'NOT_FOUND', 'Artifact was not found.');
    const file = join(this.directory, record.id, `artifact-${role}.png`);
    const stat = await lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_IMAGE_BYTES)
      throw new Error('Saved artifact is unavailable.');
    return readFile(file);
  }
}

function pngChunk(kind: string, data: Buffer): Buffer {
  const label = Buffer.from(kind);
  const result = Buffer.alloc(data.length + 12);
  result.writeUInt32BE(data.length, 0);
  label.copy(result, 4);
  data.copy(result, 8);
  result.writeUInt32BE(crc32(Buffer.concat([label, data])), data.length + 8);
  return result;
}

/** A small geometric fixture, deliberately recognizable as a synthetic sample. */
export function createSyntheticInspectionPng(view: number): Buffer {
  const size = 192;
  const rows = Buffer.alloc(size * (size * 3 + 1));
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const at = y * (size * 3 + 1) + 1 + x * 3;
      const border = x < 8 || y < 8 || x >= size - 8 || y >= size - 8;
      const grid = x % 24 === 0 || y % 24 === 0;
      const scratch =
        view === 0 &&
        x >= 47 &&
        x <= 126 &&
        Math.abs(y - (69 + (x - 47) * 0.25)) < 2;
      const second =
        view === 1 &&
        y >= 45 &&
        y <= 118 &&
        Math.abs(x - (110 - (y - 45) * 0.1)) < 2;
      const marker =
        y >= 165 && y <= 173 && x >= 20 && x < 20 + (view + 1) * 14;
      rows[at] =
        scratch || second ? 210 : border ? 40 : marker ? 44 : grid ? 210 : 235;
      rows[at + 1] =
        scratch || second ? 70 : border ? 57 : marker ? 105 : grid ? 220 : 240;
      rows[at + 2] =
        scratch || second ? 48 : border ? 65 : marker ? 123 : grid ? 222 : 238;
    }
  }
  return encodeDemoPng(rows, size, size);
}

function encodeDemoPng(rows: Buffer, width: number, height: number): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(rows)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const DEMO_WIDTH = 640;
const DEMO_HEIGHT = 400;
const DEMO_BOXES = [
  {
    x: 239,
    y: 156,
    width: 160,
    height: 73,
    majorAxisPx: 154,
    minorAxisPx: 3,
    areaPx: 432,
  },
  {
    x: 354,
    y: 192,
    width: 110,
    height: 77,
    majorAxisPx: 110,
    minorAxisPx: 2,
    areaPx: 232,
  },
];

function renderDemoEvidence(
  view: InspectionDirection | InspectionArtifactRole,
) {
  const width = DEMO_WIDTH;
  const height = DEMO_HEIGHT;
  const rows = Buffer.alloc(height * (width * 3 + 1));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const inGlass = x >= 81 && x <= 558 && y >= 62 && y <= 337;
      const edge = inGlass ? Math.min(x - 81, 558 - x, y - 62, 337 - y) : 0;
      const noise = (((x * 1597334677) ^ (y * 3812015801)) >>> 27) % 9;
      const first =
        x >= 247 && x <= 391 && Math.abs(y - (165 + (x - 247) * 0.375)) <= 1.5;
      const second =
        x >= 362 && x <= 456 && Math.abs(y - (259 - (x - 362) * 0.62)) <= 1.2;
      const fused =
        view === 'fused' ||
        view === 'overlay' ||
        view === 'score' ||
        view === 'mask';
      const visible =
        (first && (fused || view === 'front' || view === 'left')) ||
        (second && (fused || view === 'right' || view === 'back'));
      const outline =
        view === 'overlay' &&
        DEMO_BOXES.some(
          (box) =>
            x >= box.x &&
            x <= box.x + box.width &&
            y >= box.y &&
            y <= box.y + box.height &&
            (x === box.x ||
              x === box.x + box.width ||
              y === box.y ||
              y === box.y + box.height),
        );
      const illumination =
        view === 'right'
          ? x
          : view === 'left'
            ? width - x
            : view === 'back'
              ? height - y
              : y;
      const glass = inGlass
        ? 22 +
          noise +
          Math.floor(illumination / 29) +
          (edge < 3 ? 43 - edge * 11 : 0)
        : 8 + noise;
      const value =
        view === 'mask'
          ? visible
            ? 240
            : 0
          : view === 'score'
            ? visible
              ? 224
              : 6 + noise
            : visible
              ? 155 + noise * 5
              : glass;
      const colorOffset = view === 'mask' || view === 'score' ? 0 : 1;
      const at = y * (width * 3 + 1) + 1 + x * 3;
      rows[at] = outline ? 105 : value;
      rows[at + 1] = outline ? 211 : value + colorOffset * 6;
      rows[at + 2] = outline ? 185 : value + colorOffset * 11;
    }
  }
  return encodeDemoPng(rows, width, height).toString('base64');
}

function demoUpload(now: number, sampleId: string): InspectionUpload {
  const time = new Date(now).toISOString();
  return {
    schemaVersion: 2,
    recordId: `demo-${randomUUID()}`,
    sampleId,
    deviceId: 'synthetic-demo',
    capturedAt: time,
    processedAt: time,
    detectorVerdict: 'CANDIDATES_FOUND',
    simulated: true,
    result: 'review',
    algorithm: { name: 'synthetic-fixture', version: '2.0.0' },
    parameters: { source: 'generated-geometry', realMeasurement: false },
    defects: [],
    fusedCandidates: DEMO_BOXES.map((box, index) => ({
      id: `synthetic-${index + 1}`,
      coordinateSpace: 'fused',
      kind: 'scratch-candidate',
      confidence: null,
      bbox: {
        x: box.x / DEMO_WIDTH,
        y: box.y / DEMO_HEIGHT,
        width: box.width / DEMO_WIDTH,
        height: box.height / DEMO_HEIGHT,
      },
      measurements: {
        majorAxisPx: box.majorAxisPx,
        minorAxisPx: box.minorAxisPx,
        aspectRatio: box.majorAxisPx / box.minorAxisPx,
        areaPx: box.areaPx,
        definition: 'min-area-rectangle-pixel-centres-v1',
      },
    })),
    images: INSPECTION_DIRECTIONS.map((direction) => ({
      direction,
      mimeType: 'image/png',
      dataBase64: renderDemoEvidence(direction),
    })),
    artifacts: INSPECTION_ARTIFACT_ROLES.map((role) => ({
      role,
      mimeType: 'image/png',
      dataBase64: renderDemoEvidence(role),
    })),
    notes: '合成样片。候选与像素数据用于试走复核和报告流程。',
  };
}

function markdown(value: string): string {
  return value.replace(/[\\`*_{}[\]<>#|!]/g, '\\$&').replace(/\r?\n/g, ' ');
}

function report(record: InspectionRecord): string {
  const directionLabels = { front: '前', right: '右', back: '后', left: '左' };
  return [
    '# 光学表面检测记录',
    '',
    record.simulated
      ? '**数据性质：合成演示。图像与候选缺陷由程序生成，不代表真实样品、设备在线状态或算法性能。**'
      : '**数据性质：设备上传。判定与缺陷由上传方算法提供。人工复核结论另行列出。**',
    '',
    `- 记录编号：${record.id}`,
    `- 样品编号：${markdown(record.sampleId)}`,
    `- 设备编号：${record.deviceId}`,
    `- 协议版本：${record.schemaVersion}`,
    `- 采集时间：${record.capturedAt ?? '未知（未使用处理或上传时间代替）'}`,
    ...(record.schemaVersion === 2
      ? [
          `- 处理完成时间：${record.processedAt}`,
          `- 检测器候选结果：${record.detectorVerdict}`,
        ]
      : []),
    `- 接收时间：${record.receivedAt}`,
    `- 上传方判定：${record.result}`,
    `- 上传方算法：${markdown(record.algorithm.name)} / ${markdown(record.algorithm.version)}`,
    `- 候选缺陷数：${record.defectCount}`,
    '',
    '## 人工复核',
    '',
    ...(record.review
      ? [
          `- 结论：${INSPECTION_REVIEW_LABELS[record.review.decision]}`,
          `- 保存时间：${record.review.reviewedAt}`,
          `- 备注：${markdown(record.review.note) || '无'}`,
        ]
      : [
          record.schemaVersion === 2
            ? '尚需人工复核。未发现候选不等于合格。'
            : '尚需人工复核。',
        ]),
    '',
    '## 候选缺陷',
    '',
    ...(record.schemaVersion === 2
      ? record.fusedCandidates?.length
        ? record.fusedCandidates.map(
            (item) =>
              `- ${item.id}｜融合图坐标｜${item.kind}｜置信度：${item.confidence === null ? '未提供' : item.confidence}｜归一化边界框：${JSON.stringify(item.bbox)}｜长轴：${item.measurements.majorAxisPx} px｜短轴：${item.measurements.minorAxisPx} px｜长宽比：${item.measurements.aspectRatio}｜面积：${item.measurements.areaPx} px｜定义：${item.measurements.definition}`,
          )
        : ['未发现融合候选；不构成无缺陷或合格结论。']
      : record.defects.length
        ? record.defects.map(
            (item) =>
              `- ${item.id}｜${directionLabels[item.direction]}向｜${markdown(item.kind)}｜置信度：${item.confidence === null ? '未提供' : item.confidence}｜归一化边界框：${JSON.stringify(item.bbox)}`,
          )
        : ['无候选缺陷记录。']),
    ...(record.schemaVersion === 2
      ? [
          '',
          '## 像素几何定义与证据',
          '',
          'min-area-rectangle-pixel-centres-v1：在候选像素中心点上计算最小面积旋转外接矩形，报告长短轴像素长度。长宽比由检测器按其版本定义计算，面积为候选像素数。未做物理尺寸标定，不代表标准等级。',
          '候选来自四向融合坐标，不归属于任何单一照明方向，不在四张原图上重复计数。',
          ...(record.artifacts ?? []).map(
            (item) =>
              `- 处理证据：${item.role}｜${item.width} × ${item.height} px`,
          ),
        ]
      : []),
    '',
    '## 检测参数',
    '',
    '```json',
    JSON.stringify(record.parameters, null, 2),
    '```',
    '',
    '## 备注',
    '',
    markdown(record.notes) || '无。',
    '',
    '本报告未执行独立图像分析，未验证划痕尺寸、检测精度或合格标准。归一化坐标不等于物理尺寸；没有标定数据时不能换算毫米。',
    '',
  ].join('\n');
}

export interface InspectionServerOptions {
  token: string;
  stateDir?: string;
  port?: number;
  host?: '127.0.0.1' | '::1';
  now?: () => number;
  maxBodyBytes?: number;
  offlineAfterMs?: number;
  /** Absent by default. A failed notification never changes a saved inspection. */
  automation?: Omit<InspectionAutomationOptions, 'stateDir' | 'now'> & {
    pollIntervalMs?: number;
  };
}

export interface InspectionServer {
  server: Server;
  host: string;
  port: number;
  close(): Promise<void>;
}

export async function createInspectionServer(
  options: InspectionServerOptions,
): Promise<InspectionServer> {
  if (
    typeof options.token !== 'string' ||
    options.token.length < 32 ||
    /\s/.test(options.token)
  )
    throw new Error(
      'INSPECTION_TOKEN must contain at least 32 non-whitespace characters.',
    );
  const host = options.host ?? '127.0.0.1';
  if (host !== '127.0.0.1' && host !== '::1')
    throw new Error('Inspection service may only bind a loopback address.');
  const port = options.port ?? 8040;
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new Error('INSPECTION_PORT is invalid.');
  const maximum = options.maxBodyBytes ?? INSPECTION_MAX_BODY_BYTES;
  if (
    !Number.isSafeInteger(maximum) ||
    maximum <= 0 ||
    maximum > INSPECTION_MAX_BODY_BYTES
  )
    throw new Error('maxBodyBytes is invalid.');
  const offlineAfterMs = options.offlineAfterMs ?? 30_000;
  if (!Number.isFinite(offlineAfterMs) || offlineAfterMs <= 0)
    throw new Error('offlineAfterMs is invalid.');
  const now = options.now ?? Date.now;
  const stateDir = resolve(options.stateDir ?? 'work/inspection');
  await privateDirectory(stateDir);
  const store = new InspectionStore(join(stateDir, 'records'), now);
  await store.initialize();
  const pollIntervalMs = options.automation?.pollIntervalMs ?? 5000;
  if (
    options.automation &&
    (!Number.isFinite(pollIntervalMs) ||
      pollIntervalMs < 20 ||
      pollIntervalMs > 60_000)
  )
    throw new Error('Automation pollIntervalMs must be between 20 and 60000.');
  const automation = options.automation
    ? new InspectionAutomationQueue({
        ...options.automation,
        stateDir: join(stateDir, 'automation'),
        now,
      })
    : null;
  let closing = false;
  let automationTask: Promise<void> | undefined;
  const automationWarning = () => {
    // Deliberately omit exception details: a transport error can contain credentials.
    process.stderr.write(
      'Inspection automation is pending; saved detection records remain available.\n',
    );
  };
  const reconcileAutomation = async () => {
    if (!automation) return;
    try {
      await automation.reconcile(
        [...store.records.values()].map(({ record }) => record),
      );
    } catch {
      automationWarning();
    }
  };
  const pumpAutomation = (): Promise<void> => {
    if (!automation || closing) return Promise.resolve();
    if (automationTask) return automationTask;
    automationTask = (async () => {
      await reconcileAutomation();
      try {
        await automation.dispatch();
      } catch {
        automationWarning();
      }
    })().finally(() => {
      automationTask = undefined;
    });
    return automationTask;
  };
  // Only filesystem work is awaited during startup; unavailable n8n never delays readiness.
  await reconcileAutomation();
  const devices = new Map<string, InspectionDevice>();
  const expected = Buffer.from(options.token);
  const server = createServer(async (request, response) => {
    try {
      const rawPath = (request.url ?? '/').split('?')[0];
      if (rawPath === '/health' && request.method === 'GET') {
        json(response, 200, {
          ok: true,
          service: 'inspection',
          schemaVersion: 1,
        });
        return;
      }
      if (!rawPath.startsWith('/v1/'))
        throw new RequestError(404, 'NOT_FOUND', 'Endpoint was not found.');
      const supplied = Buffer.from(
        (request.headers.authorization ?? '').replace(/^Bearer /i, ''),
      );
      if (
        !/^Bearer /i.test(request.headers.authorization ?? '') ||
        supplied.length !== expected.length ||
        !timingSafeEqual(supplied, expected)
      ) {
        request.resume();
        response.setHeader('WWW-Authenticate', 'Bearer');
        throw new RequestError(
          401,
          'UNAUTHORIZED',
          'A valid inspection token is required.',
        );
      }
      // Match raw segments before URL normalization; encoded separators and dot paths never become filenames.
      if (/%|\\|\.{2}/.test(rawPath))
        invalid('Encoded or traversing paths are not allowed.');
      if (rawPath === '/v1/status' && request.method === 'GET') {
        json(response, 200, {
          devices: [...devices.values()].map((device) => ({
            ...device,
            state:
              now() - Date.parse(device.lastSeenAt) > offlineAfterMs
                ? 'offline'
                : device.state,
          })),
          recordCount: store.records.size,
        });
        return;
      }
      if (rawPath === '/v1/heartbeats' && request.method === 'POST') {
        const device = {
          ...parseHeartbeat(
            await readJson(request, Math.min(maximum, 16 * 1024)),
          ),
          lastSeenAt: new Date(now()).toISOString(),
        };
        const previous = devices.get(device.deviceId);
        if (previous && previous.simulated !== device.simulated)
          throw new RequestError(
            409,
            'DEVICE_CONFLICT',
            'A device ID cannot switch between synthetic and real data.',
          );
        devices.set(device.deviceId, device);
        json(response, 200, { device });
        return;
      }
      if (rawPath === '/v1/records' && request.method === 'GET') {
        const records = store
          .list()
          .sort(
            (a, b) =>
              (b.capturedAt ?? b.processedAt ?? b.receivedAt).localeCompare(
                a.capturedAt ?? a.processedAt ?? a.receivedAt,
              ) ||
              b.receivedAt.localeCompare(a.receivedAt) ||
              a.id.localeCompare(b.id),
          );
        json(response, 200, { records });
        return;
      }
      if (rawPath === '/v1/records' && request.method === 'POST') {
        const saved = await store.save(
          parseUpload(await readJson(request, maximum)),
        );
        json(response, saved.created ? 201 : 200, { record: saved.record });
        if (saved.created) void pumpAutomation();
        return;
      }
      if (rawPath === '/v1/demo' && request.method === 'POST') {
        const input = object(
          await readJson(request, Math.min(maximum, 16 * 1024), true),
          'demo',
        );
        fields(input, ['sampleId'], 'demo');
        const saved = await store.save(
          parseUpload(
            demoUpload(
              now(),
              input.sampleId === undefined
                ? '演示样片 DF-001'
                : text(input.sampleId, 'sampleId'),
            ),
          ),
        );
        json(response, 201, { record: saved.record });
        if (saved.created) void pumpAutomation();
        return;
      }
      const reviewMatch =
        /^\/v1\/records\/([A-Za-z0-9][A-Za-z0-9_-]{0,79})\/review$/.exec(
          rawPath,
        );
      if (reviewMatch && request.method === 'POST') {
        const review = await store.saveReview(
          reviewMatch[1],
          parseReview(await readJson(request, Math.min(maximum, 8192))),
        );
        json(response, 200, { review });
        return;
      }
      const match =
        /^\/v1\/records\/([A-Za-z0-9][A-Za-z0-9_-]{0,79})(?:\/(report|images\/(front|right|back|left)|artifacts\/(fused|score|mask|overlay)))?$/.exec(
          rawPath,
        );
      if (match && request.method === 'GET') {
        const record = store.get(match[1]);
        if (!record)
          throw new RequestError(404, 'NOT_FOUND', 'Record was not found.');
        if (match[2] === 'report') {
          const bytes = Buffer.from(report(record));
          response.writeHead(200, {
            'Content-Type': 'text/markdown; charset=utf-8',
            'Content-Disposition': `attachment; filename="inspection-${record.id}.md"`,
            'Content-Length': bytes.length,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          });
          response.end(bytes);
          return;
        }
        if (match[3]) {
          const item = match[3] as InspectionDirection;
          const bytes = await store.image(record, item);
          response.writeHead(200, {
            'Content-Type': record.images.find(
              (candidate) => candidate.direction === item,
            )!.mimeType,
            'Content-Length': bytes.length,
            'Cache-Control': 'private, no-store',
            'X-Content-Type-Options': 'nosniff',
          });
          response.end(bytes);
          return;
        }
        if (match[4]) {
          const bytes = await store.artifact(
            record,
            match[4] as InspectionArtifactRole,
          );
          response.writeHead(200, {
            'Content-Type': 'image/png',
            'Content-Length': bytes.length,
            'Cache-Control': 'private, no-store',
            'X-Content-Type-Options': 'nosniff',
          });
          response.end(bytes);
          return;
        }
        json(response, 200, { record });
        return;
      }
      throw new RequestError(404, 'NOT_FOUND', 'Endpoint was not found.');
    } catch (error) {
      if (response.headersSent) {
        response.destroy();
        return;
      }
      if (error instanceof RequestError)
        json(response, error.status, {
          error: { code: error.code, message: error.message },
        });
      else
        json(response, 500, {
          error: {
            code: 'STORAGE_UNAVAILABLE',
            message:
              'Local inspection storage is unavailable. No successful write is being claimed.',
          },
        });
    }
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  await new Promise<void>((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolvePromise();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Inspection server has no TCP address.');
  const automationTimer = automation
    ? setInterval(() => {
        void pumpAutomation();
      }, pollIntervalMs)
    : undefined;
  automationTimer?.unref();
  if (automation) void pumpAutomation();
  return {
    server,
    host,
    port: address.port,
    close: async () => {
      closing = true;
      if (automationTimer) clearInterval(automationTimer);
      await new Promise<void>((resolvePromise, reject) => {
        server.close((error) => (error ? reject(error) : resolvePromise()));
        server.closeIdleConnections();
      });
      await automationTask;
    },
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  createInspectionServer({
    token: process.env.INSPECTION_TOKEN ?? '',
    stateDir: process.env.INSPECTION_STATE_DIR,
    port:
      process.env.INSPECTION_PORT === undefined
        ? 8040
        : Number(process.env.INSPECTION_PORT),
    automation:
      process.env.INSPECTION_N8N_WEBHOOK_URL || process.env.INSPECTION_N8N_TOKEN
        ? {
            webhookUrl: process.env.INSPECTION_N8N_WEBHOOK_URL ?? '',
            token: process.env.INSPECTION_N8N_TOKEN ?? '',
            includeSimulated:
              process.env.INSPECTION_N8N_INCLUDE_SIMULATED === 'true',
          }
        : undefined,
  })
    .then((service) => {
      process.stdout.write(
        `Local inspection service listening on http://${service.host}:${service.port}\n`,
      );
      for (const signal of ['SIGINT', 'SIGTERM'] as const)
        process.once(signal, () => {
          void service.close().then(() => process.exit(0));
        });
    })
    .catch((error: unknown) => {
      process.stderr.write(
        `${error instanceof Error ? error.message : 'Inspection service failed.'}\n`,
      );
      process.exitCode = 1;
    });
}
