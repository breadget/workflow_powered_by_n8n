/** Local preparation only: the public site cannot use this proxy. */
export interface InspectionProxyConfig {
  url?: string;
  token?: string;
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const SAFE_PATH =
  /^(?:status|records|demo|records\/[A-Za-z0-9_-]{1,100}(?:\/(?:review|report|images\/(?:front|right|back|left)|artifacts\/(?:fused|score|mask|overlay)))?)$/;

function error(message: string, status: number) {
  return Response.json(
    { error: { message } },
    {
      status,
      headers: { 'Cache-Control': 'no-store' },
    },
  );
}

export function inspectionRequestAllowed(request: Request): boolean {
  const url = new URL(request.url);
  if (
    !LOOPBACK.has(url.hostname) ||
    !['http:', 'https:'].includes(url.protocol)
  )
    return false;
  if (request.headers.get('Sec-Fetch-Site') === 'cross-site') return false;
  if (
    request.headers.get('Origin') &&
    request.headers.get('Origin') !== url.origin
  )
    return false;
  const host = request.headers.get('Host');
  if (host && host !== url.host) return false;
  const forwardedHost = request.headers.get('X-Forwarded-Host');
  if (forwardedHost && forwardedHost !== url.host) return false;
  const forwardedProto = request.headers.get('X-Forwarded-Proto');
  if (forwardedProto && forwardedProto !== url.protocol.slice(0, -1))
    return false;
  if (request.headers.has('Forwarded')) return false;
  for (const key of ['X-Real-IP', 'X-Forwarded-For']) {
    const value = request.headers.get(key);
    if (value && value.split(',').some((entry) => !LOOPBACK.has(entry.trim())))
      return false;
  }
  return true;
}

export async function proxyInspection(
  request: Request,
  path: string,
  config: InspectionProxyConfig,
): Promise<Response> {
  if (!inspectionRequestAllowed(request))
    return error('检测模块当前仅供本机准备与验证。', 404);
  if (!SAFE_PATH.test(path)) return error('没有这个检测接口。', 404);
  const reviewWrite = path.endsWith('/review');
  if (
    (request.method === 'GET' && reviewWrite) ||
    (request.method !== 'GET' &&
      !(request.method === 'POST' && (path === 'demo' || reviewWrite)))
  ) {
    return error('此操作暂未开放。', 405);
  }
  let base: URL;
  try {
    base = new URL(config.url ?? '');
    if (
      base.protocol !== 'http:' ||
      !LOOPBACK.has(base.hostname) ||
      base.hostname === 'localhost' ||
      base.username ||
      base.password ||
      base.pathname !== '/' ||
      base.search ||
      base.hash ||
      !config.token ||
      config.token.length < 32
    )
      throw new Error('Invalid configuration');
  } catch {
    return error(
      '本地检测服务尚未连接。请运行 npm run dev:inspection 后刷新。',
      503,
    );
  }
  let body: string | undefined;
  if (request.method === 'POST') {
    const origin = request.headers.get('Origin');
    if (!origin || origin !== new URL(request.url).origin)
      return error('请从本机检测页面提交操作。', 403);
    if (!request.headers.get('Content-Type')?.startsWith('application/json'))
      return error('请使用 JSON 请求。', 415);
    const limit = reviewWrite ? 8192 : 1024;
    if (Number(request.headers.get('Content-Length') ?? 0) > limit)
      return error('提交内容过大。', 413);
    if (!request.body) return error('请求内容为空。', 400);
    const reader = request.body.getReader();
    const parts: Uint8Array[] = [];
    let length = 0;
    try {
      while (true) {
        const item = await reader.read();
        if (item.done) break;
        length += item.value.byteLength;
        if (length > limit) {
          await reader.cancel();
          return error('提交内容过大。', 413);
        }
        parts.push(item.value);
      }
    } finally {
      reader.releaseLock();
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const part of parts) {
      bytes.set(part, offset);
      offset += part.length;
    }
    body = new TextDecoder().decode(bytes);
    try {
      const value = JSON.parse(body);
      if (
        !value ||
        typeof value !== 'object' ||
        Array.isArray(value) ||
        (!reviewWrite &&
          (Object.keys(value).some((key) => key !== 'sampleId') ||
            (value.sampleId !== undefined &&
              (typeof value.sampleId !== 'string' ||
                value.sampleId.length > 100))))
      )
        throw new Error();
    } catch {
      return error('请求内容有误，请检查后重试。', 400);
    }
  }
  try {
    const upstream = await fetch(new URL(`/v1/${path}`, base), {
      method: request.method,
      headers: {
        Authorization: `Bearer ${config.token}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body,
      signal: AbortSignal.timeout(12_000),
      redirect: 'manual',
    });
    if (upstream.status >= 300 && upstream.status < 400) {
      await upstream.body?.cancel();
      return error('本地检测服务返回了无效地址。', 502);
    }
    if (upstream.status === 401 || upstream.status === 403) {
      await upstream.body?.cancel();
      return error('本地检测连接配置不一致，请重新启动本地检测。', 503);
    }
    const headers = new Headers({
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    });
    for (const name of ['Content-Type', 'Content-Disposition']) {
      const value = upstream.headers.get(name);
      if (value) headers.set(name, value);
    }
    return new Response(upstream.body, { status: upstream.status, headers });
  } catch {
    return error('本地检测服务暂时无法连接。请检查启动窗口，再刷新重试。', 503);
  }
}
