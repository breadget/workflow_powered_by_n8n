'use client';

import Image from 'next/image';
import Link from 'next/link';
import {
  type SubmitEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import {
  ArrowDownToLine,
  ArrowUpRight,
  Camera,
  DoorClosed,
  FlaskConical,
  Layers,
  Lightbulb,
  RefreshCw,
  ScanLine,
  Search,
  Workflow,
} from 'lucide-react';
import {
  INSPECTION_DIRECTIONS,
  INSPECTION_REVIEW_DECISIONS,
  INSPECTION_REVIEW_LABELS,
  type InspectionArtifactRole,
  type InspectionDevice,
  type InspectionDirection,
  type InspectionImage,
  type InspectionRecord,
  type InspectionRecordSummary,
  type InspectionResult,
  type InspectionReview,
  type InspectionReviewDecision,
  type InspectionReviewInput,
  type InspectionStatus,
} from '@/lib/inspection/protocol';
import styles from './inspection.module.css';

const IMAGE_LABELS = {
  front: '前向原图',
  right: '右向原图',
  back: '后向原图',
  left: '左向原图',
  fused: '融合图',
  score: '算法特征图',
  mask: '候选掩膜',
  overlay: '算法标注图',
} satisfies Record<InspectionDirection | InspectionArtifactRole, string>;

type ImageView = keyof typeof IMAGE_LABELS;
type EvidenceImage = Pick<InspectionImage, 'url' | 'width' | 'height'>;

const RESULT_LABELS: Record<InspectionResult, string> = {
  pass: '设备判定通过',
  review: '待复核',
  fail: '设备判定未通过',
  error: '检测异常',
};
const DEVICE_LABELS: Record<InspectionDevice['state'], string> = {
  idle: '设备在线',
  capturing: '正在采图',
  analyzing: '正在分析',
  error: '设备异常',
  offline: '设备离线',
};
const timeFormatter = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});
const pixels = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });

function RecordedTime({ value }: { value?: string | null }) {
  return value && Number.isFinite(Date.parse(value)) ? (
    <time dateTime={value}>{timeFormatter.format(new Date(value))}</time>
  ) : (
    <span>未知</span>
  );
}

function RecordResult({ record }: { record: InspectionRecordSummary }) {
  const result = record.review?.decision ?? record.result;
  return (
    <span className={styles.result} data-result={result}>
      {record.review
        ? INSPECTION_REVIEW_LABELS[record.review.decision]
        : RESULT_LABELS[record.result]}
    </span>
  );
}

async function readApi<T>(path: string, init?: RequestInit): Promise<T> {
  const timeout = AbortSignal.timeout(15_000);
  const response = await fetch(`/api/inspection/${path}`, {
    ...init,
    cache: 'no-store',
    signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
  });
  const value = (await response.json().catch(() => null)) as
    | (T & {
        error?: { message?: string };
      })
    | null;
  if (!response.ok || value === null)
    throw new Error(value?.error?.message ?? '请求失败，请稍后重试。');
  return value;
}

function DeviceStatus({
  device,
  loading,
  unavailable,
}: {
  device?: InspectionDevice;
  loading: boolean;
  unavailable: boolean;
}) {
  const live = Boolean(device && device.state !== 'offline' && !unavailable);
  const observed = live ? device : undefined;
  const checks = [
    {
      name: '相机',
      icon: Camera,
      value: observed?.cameraConnected,
      ready: '已连接',
      issue: '未连接',
    },
    {
      name: '灯控板',
      icon: Lightbulb,
      value: observed?.lightControllerConnected,
      ready: '已连接',
      issue: '未连接',
    },
    {
      name: '舱门',
      icon: DoorClosed,
      value: observed?.doorClosed,
      ready: '已关闭',
      issue: '门开',
    },
    {
      name: '托盘',
      icon: Layers,
      value: observed?.carrierSeated,
      ready: '已到位',
      issue: '未到位',
    },
  ];
  const actions = [
    observed?.doorClosed === false ? '关上检测舱门' : '',
    observed?.carrierSeated === false ? '将托盘推到位' : '',
    observed?.cameraConnected === false ? '检查相机连接' : '',
    observed?.lightControllerConnected === false ? '检查灯控板连接' : '',
  ].filter(Boolean);

  return (
    <section className={styles.devicePanel} aria-label="设备状态">
      <div className={styles.deviceSummary}>
        <p
          className={styles.deviceIndicator}
          data-state={unavailable ? 'unknown' : (device?.state ?? 'unknown')}
        >
          <span aria-hidden="true" />
          {loading
            ? '正在读取设备'
            : unavailable
              ? '状态读取失败'
              : device
                ? DEVICE_LABELS[device.state]
                : '等待设备连接'}
        </p>
        <p className={styles.deviceName}>{device?.name ?? '树莓派检测机台'}</p>
      </div>
      <dl className={styles.deviceChecks}>
        {checks.map(({ name, icon: Icon, value, ready, issue }) => (
          <div key={name}>
            <dt>
              <Icon size={17} aria-hidden="true" />
              {name}
            </dt>
            <dd
              data-state={
                value === true ? 'ready' : value === false ? 'issue' : 'unknown'
              }
            >
              {value === true ? ready : value === false ? issue : '未上报'}
            </dd>
          </div>
        ))}
      </dl>
      {!loading && (
        <p className={styles.deviceNote}>
          {unavailable ? (
            '刷新后可重试设备连接。'
          ) : actions.length ? (
            `请${actions.join('、')}。`
          ) : device ? (
            <>
              最近心跳 <RecordedTime value={device.lastSeenAt} />
            </>
          ) : (
            '收到设备心跳后，这里会显示机台状态。'
          )}
        </p>
      )}
    </section>
  );
}

function EvidenceFigure({
  image,
  label,
  marks,
  activeId,
}: {
  image?: EvidenceImage;
  label: string;
  marks:
    | InspectionRecord['defects']
    | NonNullable<InspectionRecord['fusedCandidates']>;
  activeId: string | null;
}) {
  const [state, setState] = useState<'loading' | 'loaded' | 'error'>('loading');
  const [attempt, setAttempt] = useState(0);
  if (!image)
    return (
      <div className={styles.imageStage}>
        <p>此记录暂无这张图。</p>
      </div>
    );
  const src = attempt ? `${image.url}?image_retry=${attempt}` : image.url;

  return (
    <div className={styles.imageStage} aria-busy={state === 'loading'}>
      {state === 'error' ? (
        <div className={styles.imageError} role="alert">
          <p>图片加载失败。</p>
          <button
            className={styles.secondary}
            onClick={() => {
              setState('loading');
              setAttempt((value) => value + 1);
            }}
          >
            <RefreshCw size={15} aria-hidden="true" />
            重试图片
          </button>
        </div>
      ) : (
        <div
          className={styles.imageFrame}
          style={{
            aspectRatio: `${image.width} / ${image.height}`,
            maxWidth: `${(460 * image.width) / image.height}px`,
          }}
        >
          <Image
            unoptimized
            key={src}
            src={src}
            alt={label}
            width={image.width}
            height={image.height}
            onLoad={() => setState('loaded')}
            onError={() => setState('error')}
          />
          {state === 'loading' && (
            <output className={styles.imageLoading}>正在加载图片…</output>
          )}
          {state === 'loaded' &&
            marks.map(({ id, bbox }, index) => (
              <span
                key={id}
                className={styles.mark}
                data-active={id === activeId}
                aria-hidden="true"
                style={{
                  left: `${bbox.x * 100}%`,
                  top: `${bbox.y * 100}%`,
                  width: `${bbox.width * 100}%`,
                  height: `${bbox.height * 100}%`,
                }}
              >
                <span>{index + 1}</span>
              </span>
            ))}
        </div>
      )}
    </div>
  );
}

function ReviewForm({
  record,
  onSave,
  onReload,
}: {
  record: InspectionRecord;
  onSave: (review: InspectionReview) => void;
  onReload: () => void;
}) {
  const [decision, setDecision] = useState<InspectionReviewDecision | ''>(
    record.review?.decision ?? '',
  );
  const [note, setNote] = useState(record.review?.note ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const unchanged =
    decision === record.review?.decision && note.trim() === record.review?.note;

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!decision || saving || unchanged) return;
    setSaving(true);
    setError('');
    try {
      const payload: InspectionReviewInput = {
        decision,
        note: note.trim(),
        expectedVersion: record.review?.version ?? 0,
      };
      const { review } = await readApi<{ review: InspectionReview }>(
        `records/${record.id}/review`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
      );
      onSave(review);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '复核保存失败。');
    } finally {
      setSaving(false);
    }
  }

  return (
    <form
      className={styles.reviewForm}
      onSubmit={(event) => void submit(event)}
    >
      <h3>人工复核</h3>
      <label>
        <span>复核结论</span>
        <select
          required
          value={decision}
          onChange={(event) =>
            setDecision(event.target.value as typeof decision)
          }
        >
          <option value="" disabled>
            选择结论
          </option>
          {INSPECTION_REVIEW_DECISIONS.map((item) => (
            <option key={item} value={item}>
              {INSPECTION_REVIEW_LABELS[item]}
            </option>
          ))}
        </select>
      </label>
      <label>
        <span>
          备注 <span className={styles.muted}>选填</span>
        </span>
        <textarea
          rows={2}
          maxLength={1000}
          value={note}
          onChange={(event) => setNote(event.target.value)}
        />
      </label>
      {error && (
        <div className={styles.inlineError} role="alert">
          <p>{error}</p>
          <button
            type="button"
            className={styles.textButton}
            onClick={onReload}
          >
            重新读取记录
          </button>
        </div>
      )}
      <div className={styles.reviewActions}>
        <button
          type="submit"
          className={styles.primary}
          disabled={!decision || saving || unchanged}
        >
          {saving ? '正在保存…' : '保存复核'}
        </button>
        {record.review && (
          <output>
            已保存 <RecordedTime value={record.review.reviewedAt} />
          </output>
        )}
      </div>
    </form>
  );
}

function RecordEvidence({
  record,
  onSave,
  onReload,
}: {
  record: InspectionRecord;
  onSave: (review: InspectionReview) => void;
  onReload: () => void;
}) {
  const [view, setView] = useState<ImageView>(
    record.artifacts?.some((item) => item.role === 'fused') ? 'fused' : 'front',
  );
  const [showMarks, setShowMarks] = useState(true);
  const [activeId, setActiveId] = useState<string | null>(null);
  const viewer = useRef<HTMLDivElement>(null);
  const image =
    record.images.find((item) => item.direction === view) ??
    record.artifacts?.find((item) => item.role === view);
  const hasFused = record.schemaVersion === 2;
  const diagnostics =
    record.artifacts?.filter((item) => item.role !== 'fused') ?? [];
  const candidates = hasFused
    ? (record.fusedCandidates ?? [])
    : record.defects.filter((item) => item.direction === view);
  const currentMarks = !hasFused || view === 'fused' ? candidates : [];

  function selectCandidate(id: string) {
    if (hasFused) setView('fused');
    setShowMarks(true);
    setActiveId(id);
    viewer.current?.scrollIntoView({ block: 'nearest' });
  }

  return (
    <div className={styles.evidence}>
      <div className={styles.viewer} ref={viewer}>
        <fieldset className={styles.imageToolbar} aria-label="选择检测图片">
          {hasFused && (
            <button
              aria-pressed={view === 'fused'}
              onClick={() => setView('fused')}
            >
              融合图
            </button>
          )}
          {INSPECTION_DIRECTIONS.map((direction) => (
            <button
              key={direction}
              aria-pressed={view === direction}
              onClick={() => setView(direction)}
            >
              {IMAGE_LABELS[direction]}
            </button>
          ))}
        </fieldset>
        <EvidenceFigure
          key={view}
          image={image}
          label={`${record.sampleId} · ${IMAGE_LABELS[view]}`}
          marks={showMarks ? currentMarks : []}
          activeId={activeId}
        />
        <div className={styles.imageCaption}>
          <span>
            {IMAGE_LABELS[view]}
            {image && ` · ${image.width} × ${image.height} px`}
          </span>
          <div>
            {currentMarks.length > 0 && (
              <label className={styles.markToggle}>
                <input
                  type="checkbox"
                  checked={showMarks}
                  onChange={(event) => setShowMarks(event.target.checked)}
                />
                显示标记
              </label>
            )}
            {image && (
              <a href={image.url} target="_blank" rel="noreferrer">
                查看大图 <ArrowUpRight size={14} aria-hidden="true" />
              </a>
            )}
          </div>
        </div>
        {diagnostics.length > 0 && (
          <details
            className={styles.extras}
            open={diagnostics.some((item) => item.role === view) || undefined}
          >
            <summary>算法辅助图</summary>
            <fieldset
              className={styles.imageToolbar}
              aria-label="选择算法辅助图"
            >
              {diagnostics.map(({ role }) => (
                <button
                  key={role}
                  aria-pressed={view === role}
                  onClick={() => setView(role)}
                >
                  {IMAGE_LABELS[role]}
                </button>
              ))}
            </fieldset>
          </details>
        )}
      </div>
      <div className={styles.evidenceSide}>
        <section className={styles.candidates} aria-label="划痕候选">
          <div className={styles.sectionHeading}>
            <h3>划痕候选</h3>
            <span>{candidates.length} 处</span>
          </div>
          {candidates.length ? (
            <ol className={styles.candidateList}>
              {candidates.map((candidate, index) => (
                <li key={candidate.id}>
                  <button
                    type="button"
                    aria-pressed={candidate.id === activeId}
                    onClick={() => selectCandidate(candidate.id)}
                  >
                    <span className={styles.candidateNumber}>{index + 1}</span>
                    <span>
                      <strong>疑似划痕</strong>
                      {'measurements' in candidate && (
                        <small>
                          长轴{' '}
                          {pixels.format(candidate.measurements.majorAxisPx)} px
                          · 短轴{' '}
                          {pixels.format(candidate.measurements.minorAxisPx)} px
                        </small>
                      )}
                    </span>
                    <ScanLine size={16} aria-hidden="true" />
                  </button>
                </li>
              ))}
            </ol>
          ) : (
            <p className={styles.muted}>
              当前证据图没有候选标记，请结合原图复核。
            </p>
          )}
          {hasFused && candidates.length > 0 && (
            <p className={styles.muted}>尺寸为图像像素，物理尺寸需标定。</p>
          )}
        </section>
        <ReviewForm
          key={record.review?.version ?? 0}
          record={record}
          onSave={onSave}
          onReload={onReload}
        />
      </div>
    </div>
  );
}

export function InspectionWorkspace() {
  const [status, setStatus] = useState<InspectionStatus>();
  const [records, setRecords] = useState<InspectionRecordSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loadedRecord, setLoadedRecord] = useState<InspectionRecord>();
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [detailError, setDetailError] = useState<{
    id: string;
    message: string;
  }>();
  const [detailAttempt, setDetailAttempt] = useState(0);
  const refreshSequence = useRef(0);
  const detailRegion = useRef<HTMLElement>(null);

  const refresh = useCallback(async () => {
    const request = ++refreshSequence.current;
    try {
      const [nextStatus, list] = await Promise.all([
        readApi<InspectionStatus>('status'),
        readApi<{ records: InspectionRecordSummary[] }>('records'),
      ]);
      if (request !== refreshSequence.current) return;
      setStatus(nextStatus);
      setRecords(list.records);
      setSelectedId((current) =>
        current && list.records.some((entry) => entry.id === current)
          ? current
          : (list.records[0]?.id ?? null),
      );
      setError('');
    } catch (cause) {
      if (request === refreshSequence.current) {
        setError(
          cause instanceof Error ? cause.message : '暂时无法读取检测记录。',
        );
      }
    } finally {
      if (request === refreshSequence.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (active) void refresh();
    });
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refresh();
    }, 15_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [refresh]);

  useEffect(() => {
    if (!selectedId) return;
    const controller = new AbortController();
    void readApi<{ record: InspectionRecord }>(
      `records/${encodeURIComponent(selectedId)}`,
      { signal: controller.signal },
    )
      .then(({ record }) => {
        if (controller.signal.aborted) return;
        setLoadedRecord(record);
        setDetailError(undefined);
      })
      .catch((cause) => {
        if (!controller.signal.aborted)
          setDetailError({
            id: selectedId,
            message:
              cause instanceof Error ? cause.message : '暂时无法读取这条记录。',
          });
      });
    return () => controller.abort();
  }, [selectedId, detailAttempt]);

  async function createDemo() {
    setCreating(true);
    setActionError('');
    try {
      const { record } = await readApi<{ record: InspectionRecord }>('demo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      setQuery('');
      setLoadedRecord(record);
      setSelectedId(record.id);
      setRecords((current) =>
        current.some((entry) => entry.id === record.id)
          ? current
          : [record, ...current],
      );
      void refresh();
    } catch (cause) {
      setActionError(
        cause instanceof Error ? cause.message : '演示记录创建失败。',
      );
    } finally {
      setCreating(false);
    }
  }

  function reloadRecord() {
    setDetailError(undefined);
    setDetailAttempt((value) => value + 1);
  }

  const record = loadedRecord?.id === selectedId ? loadedRecord : undefined;
  const displayedDetailError =
    detailError?.id === selectedId ? detailError.message : '';
  const devices = status?.devices.filter((item) => !item.simulated) ?? [];
  const device =
    devices.find((item) => item.deviceId === record?.deviceId) ??
    devices.find((item) => item.state !== 'offline') ??
    devices[0];
  const search = query.trim().toLocaleLowerCase();
  const filtered = records.filter((entry) =>
    `${entry.sampleId} ${entry.deviceId} ${entry.id}`
      .toLocaleLowerCase()
      .includes(search),
  );

  return (
    <div className={styles.workspace}>
      <header className={styles.navbar}>
        <div>
          <Link href="/" className={styles.brand} prefetch={false}>
            <span className={styles.brandIcon}>
              <ScanLine size={22} aria-hidden="true" />
            </span>
            大挑
            <span className={styles.brandDivider} />
            光学检测
          </Link>
          <nav aria-label="工作台导航">
            <a href="#records">检测记录</a>
            <Link href="/workflows" prefetch={false}>
              <Workflow size={16} aria-hidden="true" />
              工作流入口
            </Link>
          </nav>
        </div>
      </header>

      <main className={styles.main}>
        <div className={styles.heading}>
          <h1>光学划痕检测工作台</h1>
          <div>
            <button
              className={styles.secondary}
              disabled={loading}
              onClick={() => void refresh()}
            >
              <RefreshCw size={16} aria-hidden="true" />
              刷新状态
            </button>
            <button
              className={styles.primary}
              disabled={creating || loading || Boolean(error)}
              onClick={() => void createDemo()}
            >
              <FlaskConical size={16} aria-hidden="true" />
              {creating ? '正在创建…' : '创建演示记录'}
            </button>
          </div>
        </div>
        {(error || actionError) && (
          <p role="alert" className={styles.alert}>
            {error || actionError}
          </p>
        )}
        <DeviceStatus
          device={device}
          loading={loading}
          unavailable={Boolean(error)}
        />

        <div id="records" className={styles.content}>
          <aside className={styles.recordList} aria-label="检测记录列表">
            <div className={styles.sectionHeading}>
              <h2>检测记录</h2>
              <span>{records.length} 条</span>
            </div>
            <label className={styles.search}>
              <Search size={16} aria-hidden="true" />
              <input
                type="search"
                aria-label="查找样品或设备"
                placeholder="查找样品或设备"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </label>
            {loading ? (
              <p className={styles.emptyList}>正在读取记录…</p>
            ) : !filtered.length ? (
              <p className={styles.emptyList}>
                {search ? '没有匹配的记录。' : '暂无记录'}
              </p>
            ) : (
              <ul className={styles.listItems}>
                {filtered.map((entry) => (
                  <li key={entry.id}>
                    <button
                      className={styles.recordItem}
                      aria-pressed={selectedId === entry.id}
                      onClick={() => {
                        setSelectedId(entry.id);
                        if (window.matchMedia('(max-width: 760px)').matches)
                          detailRegion.current?.scrollIntoView({
                            block: 'start',
                          });
                      }}
                    >
                      <strong>{entry.sampleId}</strong>
                      <span className={styles.recordMeta}>
                        <span>
                          {entry.simulated ? '演示' : '设备上传'} ·{' '}
                          <RecordedTime
                            value={
                              entry.capturedAt ??
                              entry.processedAt ??
                              entry.receivedAt
                            }
                          />
                        </span>
                        <RecordResult record={entry} />
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </aside>

          <section
            className={styles.detail}
            ref={detailRegion}
            aria-label="检测详情"
            aria-busy={Boolean(selectedId && !record && !displayedDetailError)}
          >
            {displayedDetailError ? (
              <div className={styles.blank} role="alert">
                <h2>记录读取失败</h2>
                <p>{displayedDetailError}</p>
                <button className={styles.secondary} onClick={reloadRecord}>
                  重新读取
                </button>
              </div>
            ) : record ? (
              <>
                <header className={styles.detailHeading}>
                  <div>
                    <div className={styles.sampleTitle}>
                      <h2>{record.sampleId}</h2>
                      <RecordResult record={record} />
                    </div>
                    <p>
                      {record.simulated ? '合成演示' : record.deviceId}{' '}
                      <span aria-hidden="true">·</span> 采集{' '}
                      <RecordedTime value={record.capturedAt} />
                    </p>
                  </div>
                  <a
                    className={styles.secondary}
                    href={`/api/inspection/records/${record.id}/report`}
                    download
                  >
                    <ArrowDownToLine size={16} aria-hidden="true" />
                    下载报告
                  </a>
                </header>
                <RecordEvidence
                  key={record.id}
                  record={record}
                  onReload={reloadRecord}
                  onSave={(review) => {
                    ++refreshSequence.current;
                    setLoadedRecord((current) =>
                      current?.id === record.id
                        ? { ...current, review }
                        : current,
                    );
                    setRecords((current) =>
                      current.map((item) =>
                        item.id === record.id ? { ...item, review } : item,
                      ),
                    );
                    void refresh();
                  }}
                />
                <details className={styles.parameters}>
                  <summary>记录信息</summary>
                  <dl>
                    <dt>记录编号</dt>
                    <dd>{record.id}</dd>
                    <dt>算法</dt>
                    <dd>
                      {record.algorithm.name} · {record.algorithm.version}
                    </dd>
                    {record.processedAt && (
                      <>
                        <dt>分析完成</dt>
                        <dd>
                          <RecordedTime value={record.processedAt} />
                        </dd>
                      </>
                    )}
                    <dt>归档时间</dt>
                    <dd>
                      <RecordedTime value={record.receivedAt} />
                    </dd>
                    {record.notes && (
                      <>
                        <dt>设备备注</dt>
                        <dd>{record.notes}</dd>
                      </>
                    )}
                    {Object.entries(record.parameters).map(([key, value]) => (
                      <div key={key}>
                        <dt>{key}</dt>
                        <dd>{String(value ?? '未设置')}</dd>
                      </div>
                    ))}
                  </dl>
                </details>
              </>
            ) : (
              <div className={styles.blank}>
                <ScanLine size={34} aria-hidden="true" />
                <h2>
                  {loading || selectedId
                    ? '正在加载检测记录…'
                    : '等待首条检测记录'}
                </h2>
                {!loading && !selectedId && (
                  <p>
                    连接机台后可查看实测记录，也可以先创建演示记录练习复核。
                  </p>
                )}
              </div>
            )}
          </section>
        </div>
      </main>
    </div>
  );
}
