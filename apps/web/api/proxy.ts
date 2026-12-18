export default async function handler(req: any, res: any) {
  const backendUrl = process.env.BACKEND_URL || process.env.VITE_BACKEND_URL;
  if (!backendUrl) {
    return res.status(500).json({ error: 'BACKEND_URL environment variable is not configured in Vercel' });
  }

  try {
    const incomingUrl = new URL(req.url, 'http://localhost');
    const pathParam = incomingUrl.searchParams.get('path') || '';
    incomingUrl.searchParams.delete('path');
    const qs = incomingUrl.searchParams.toString();
    const targetUrl = `${backendUrl.replace(/\/$/, '')}/api/${pathParam}${qs ? `?${qs}` : ''}`;

    const forwardHeaders: Record<string, string> = {};
    for (const h of ['content-type', 'accept', 'x-role', 'x-user-id', 'x-correlation-id']) {
      if (req.headers[h]) forwardHeaders[h] = String(req.headers[h]);
    }

    const init: RequestInit = {
      method: req.method,
      headers: forwardHeaders,
    };
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.body !== undefined) {
      init.body = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
    }

    const upstream = await fetch(targetUrl, init);
    const contentType = upstream.headers.get('content-type') || 'application/json';
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.status(upstream.status).setHeader('content-type', contentType).send(buf);
  } catch (err: any) {
    res.status(502).json({ error: 'Proxy upstream error', detail: err?.message || String(err) });
  }
}
