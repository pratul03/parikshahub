export const config = {
  runtime: 'edge',
};

export default async function handler(req: Request): Promise<Response> {
  const backendUrl = process.env.BACKEND_URL;
  if (!backendUrl) {
    return new Response(JSON.stringify({ error: 'BACKEND_URL environment variable is not configured' }), {
      status: 500,
      headers: { 'content-type': 'application/json' },
    });
  }

  const incomingUrl = new URL(req.url);
  const pathParam = incomingUrl.searchParams.get('path') || '';
  incomingUrl.searchParams.delete('path');
  const qs = incomingUrl.searchParams.toString();
  const targetUrl = `${backendUrl.replace(/\/$/, '')}/api/${pathParam}${qs ? `?${qs}` : ''}`;

  const headers = new Headers(req.headers);
  headers.delete('host');

  const init: RequestInit = {
    method: req.method,
    headers,
  };
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    init.body = req.body;
    // @ts-expect-error duplex required in edge streaming requests
    init.duplex = 'half';
  }

  const upstream = await fetch(targetUrl, init);
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: upstream.headers,
  });
}
