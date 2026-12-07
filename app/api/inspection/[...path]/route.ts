import { env } from 'cloudflare:workers';
import { proxyInspection } from '@/lib/inspection/proxy';

type Context = { params: Promise<{ path: string[] }> };

async function handle(request: Request, context: Context) {
  const { path } = await context.params;
  return proxyInspection(request, path.join('/'), {
    url: env.INSPECTION_SERVICE_URL,
    token: env.INSPECTION_TOKEN,
  });
}

export const GET = handle;
export const POST = handle;
