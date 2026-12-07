/** Shared local optical-inspection contract. Image bytes never appear in saved records. */
export const INSPECTION_DIRECTIONS = [
  'front',
  'right',
  'back',
  'left',
] as const;
export type InspectionDirection = (typeof INSPECTION_DIRECTIONS)[number];
export type InspectionResult = 'pass' | 'review' | 'fail' | 'error';
export const INSPECTION_REVIEW_DECISIONS = ['pass', 'fail', 'recheck'] as const;
export type InspectionReviewDecision =
  (typeof INSPECTION_REVIEW_DECISIONS)[number];
export const INSPECTION_REVIEW_LABELS: Record<
  InspectionReviewDecision,
  string
> = {
  pass: '合格',
  fail: '不合格',
  recheck: '需复检',
};
export interface InspectionReview {
  decision: InspectionReviewDecision;
  note: string;
  reviewedAt: string;
  version: number;
}
export interface InspectionReviewInput {
  decision: InspectionReviewDecision;
  note: string;
  expectedVersion: number;
}
export type InspectionPrimitive = string | number | boolean | null;
export const INSPECTION_ARTIFACT_ROLES = [
  'fused',
  'score',
  'mask',
  'overlay',
] as const;
export type InspectionArtifactRole = (typeof INSPECTION_ARTIFACT_ROLES)[number];
export type InspectionDetectorVerdict = 'CANDIDATES_FOUND' | 'NO_CANDIDATES';

/** Geometry comes from the shared fused coordinate system, never one light direction. */
export interface InspectionFusedCandidate {
  id: string;
  coordinateSpace: 'fused';
  kind: 'scratch-candidate';
  confidence: number | null;
  bbox: { x: number; y: number; width: number; height: number };
  measurements: {
    majorAxisPx: number;
    minorAxisPx: number;
    aspectRatio: number;
    areaPx: number;
    definition: 'min-area-rectangle-pixel-centres-v1';
  };
}

export interface InspectionArtifact {
  role: InspectionArtifactRole;
  mimeType: 'image/png';
  width: number;
  height: number;
  url: string;
}

export interface InspectionAlgorithm {
  name: string;
  version: string;
}

export interface InspectionDefect {
  id: string;
  direction: InspectionDirection;
  kind: string;
  confidence: number | null;
  bbox: { x: number; y: number; width: number; height: number };
}

export interface InspectionImage {
  direction: InspectionDirection;
  mimeType: 'image/png' | 'image/jpeg';
  width: number;
  height: number;
  /** Same-origin web proxy URL, never a filesystem path. */
  url: string;
}

export interface InspectionRecordSummary {
  id: string;
  sampleId: string;
  deviceId: string;
  capturedAt: string | null;
  processedAt?: string;
  detectorVerdict?: InspectionDetectorVerdict;
  receivedAt: string;
  simulated: boolean;
  result: InspectionResult;
  defectCount: number;
  algorithm: InspectionAlgorithm;
  review?: InspectionReview;
}

export interface InspectionRecord extends InspectionRecordSummary {
  schemaVersion: 1 | 2;
  parameters: Record<string, InspectionPrimitive>;
  defects: InspectionDefect[];
  images: InspectionImage[];
  fusedCandidates?: InspectionFusedCandidate[];
  artifacts?: InspectionArtifact[];
  notes: string;
}

export interface InspectionUpload {
  schemaVersion: 1 | 2;
  recordId: string;
  sampleId: string;
  deviceId: string;
  capturedAt: string | null;
  processedAt?: string;
  detectorVerdict?: InspectionDetectorVerdict;
  simulated: boolean;
  result: InspectionResult;
  algorithm: InspectionAlgorithm;
  parameters: Record<string, InspectionPrimitive>;
  defects: InspectionDefect[];
  images: Array<{
    direction: InspectionDirection;
    mimeType: 'image/png' | 'image/jpeg';
    dataBase64: string;
  }>;
  fusedCandidates?: InspectionFusedCandidate[];
  artifacts?: Array<{
    role: InspectionArtifactRole;
    mimeType: 'image/png';
    dataBase64: string;
  }>;
  notes: string;
}

export interface InspectionDevice {
  deviceId: string;
  name: string;
  lastSeenAt: string;
  state: 'idle' | 'capturing' | 'analyzing' | 'error' | 'offline';
  cameraConnected?: boolean | null;
  lightControllerConnected?: boolean | null;
  doorClosed: boolean | null;
  carrierSeated: boolean | null;
  simulated: boolean;
}

export type InspectionHeartbeat = Omit<InspectionDevice, 'lastSeenAt'>;

export interface InspectionStatus {
  devices: InspectionDevice[];
  recordCount: number;
}
