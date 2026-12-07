import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const stateDir = resolve(
  process.env.INSPECTION_STATE_DIR || resolve(projectDir, 'work/inspection'),
);
const servicePort = Number(process.env.INSPECTION_PORT || 8040);
const webPort = Number(process.env.INSPECTION_WEB_PORT || 3000);
const children = [];
let stopping = false;

function stop(code) {
  if (stopping) return;
  stopping = true;
  for (const child of children)
    if (child.exitCode === null) child.kill('SIGTERM');
  const timer = setTimeout(() => {
    for (const child of children)
      if (child.exitCode === null) child.kill('SIGKILL');
    process.exit(code);
  }, 3000);
  void Promise.all(
    children
      .filter((child) => child.exitCode === null)
      .map((child) => new Promise((done) => child.once('exit', done))),
  ).then(() => {
    clearTimeout(timer);
    process.exit(code);
  });
}

function child(args, env, silent = false) {
  const processChild = spawn(process.execPath, args, {
    cwd: projectDir,
    env,
    stdio: silent ? ['ignore', 'ignore', 'inherit'] : 'inherit',
  });
  children.push(processChild);
  processChild.on('error', () => {
    console.error('本地进程无法启动，请检查 Node.js 和项目依赖。');
    stop(1);
  });
  processChild.once('exit', (code) => {
    if (!stopping) stop(code ?? 1);
  });
  return processChild;
}

async function checkPort(port) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535)
    throw new Error('请设置 1024—65535 范围内的端口。');
  await new Promise((done, reject) => {
    const probe = createServer();
    probe.once('error', () =>
      reject(
        new Error(`本机 ${port} 端口已被占用，请关闭原启动窗口或更换端口。`),
      ),
    );
    probe.listen(port, '127.0.0.1', () => probe.close(done));
  });
}

try {
  if (process.argv.length > 2)
    throw new Error(
      '请通过 INSPECTION_WEB_PORT 设置网页端口；本地准备不接受其他启动参数。',
    );
  if (servicePort === webPort)
    throw new Error('检测服务与网页需要使用不同端口。');
  await Promise.all([checkPort(servicePort), checkPort(webPort)]);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await chmod(stateDir, 0o700);
  let token = process.env.INSPECTION_TOKEN?.trim();
  const tokenFile = resolve(stateDir, '.local-token');
  if (!token) {
    try {
      token = (await readFile(tokenFile, 'utf8')).trim();
    } catch (cause) {
      if (cause.code !== 'ENOENT') throw cause;
      token = randomBytes(32).toString('hex');
      await writeFile(tokenFile, token + '\n', { mode: 0o600, flag: 'wx' });
    }
    await chmod(tokenFile, 0o600);
  }
  if (token.length < 32) throw new Error('检测连接令牌至少需要 32 个字符。');
  const serviceUrl = `http://127.0.0.1:${servicePort}`;
  const env = {
    ...process.env,
    INSPECTION_STATE_DIR: stateDir,
    INSPECTION_PORT: String(servicePort),
    INSPECTION_TOKEN: token,
    INSPECTION_SERVICE_URL: serviceUrl,
  };
  child(['--import', 'tsx', 'services/inspection/server.ts'], env);
  let ready = false;
  for (let attempt = 0; attempt < 40 && !stopping; attempt++) {
    try {
      const response = await fetch(`${serviceUrl}/v1/status`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(500),
      });
      if (response.ok) {
        ready = true;
        break;
      }
    } catch {
      /* A newly started service may not yet be listening. */
    }
    await new Promise((done) => setTimeout(done, 150));
  }
  if (!ready) throw new Error('本地检测服务未能就绪，请查看上方错误。');
  console.log(`\n光学检测工作台  http://127.0.0.1:${webPort}/`);
  console.log(`检测记录保存在 ${stateDir}`);
  console.log('关闭本窗口或按 Ctrl+C 会停止本次启动的服务。云服务器未连接。\n');
  child(
    [
      'node_modules/vinext/dist/cli.js',
      'dev',
      '--hostname',
      '127.0.0.1',
      '--port',
      String(webPort),
    ],
    env,
  );
} catch (cause) {
  console.error(cause instanceof Error ? cause.message : '本地启动失败。');
  stop(1);
}
process.on('SIGINT', () => stop(130));
process.on('SIGTERM', () => stop(143));
