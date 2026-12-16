const MAX_PDF_BYTES = 25 * 1024 * 1024; // 25 MB
const FETCH_TIMEOUT_MS = 12000;

const ALLOWED_ORIGINS = new Set([
  'https://inkpdf.co',
  'https://www.inkpdf.co',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
]);

function getCorsHeaders(request) {
  const origin = request.headers.get('Origin') || '';
  const isExtensionOrigin = origin.startsWith('chrome-extension://');
  const allowOrigin =
    ALLOWED_ORIGINS.has(origin) || isExtensionOrigin ? origin : 'https://inkpdf.co';

  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function isBlockedHostname(hostname) {
  const host = (hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    return true;
  }

  // Block common private/loopback/link-local IPv4 ranges
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const [a, b] = ipv4Match.slice(1).map(Number);
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
  }

  // Block loopback/link-local/unique-local IPv6
  if (host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80')) {
    return true;
  }

  return false;
}

function startsWithPdfHeader(bytes) {
  // "%PDF-" in ASCII
  return (
    bytes &&
    bytes.length >= 5 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  );
}

export async function handleProxyPdf(request) {
  const corsHeaders = getCorsHeaders(request);

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (request.method !== 'GET') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }

  const reqUrl = new URL(request.url);
  const rawTarget = reqUrl.searchParams.get('url');

  if (!rawTarget) {
    return new Response(JSON.stringify({ error: 'Missing url query parameter' }), {
      status: 400,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }

  let parsedTarget;
  try {
    parsedTarget = new URL(rawTarget);
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid target URL' }), {
      status: 400,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }

  if (!['http:', 'https:'].includes(parsedTarget.protocol)) {
    return new Response(JSON.stringify({ error: 'Only HTTP/HTTPS URLs are allowed' }), {
      status: 400,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }

  if (isBlockedHostname(parsedTarget.hostname)) {
    return new Response(JSON.stringify({ error: 'Target hostname is not permitted' }), {
      status: 403,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  try {
    const upstreamRes = await fetch(parsedTarget.toString(), {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        Accept: 'application/pdf,*/*;q=0.8',
        'User-Agent': 'InkPDF-Proxy/1.0 (+https://inkpdf.co)',
      },
    });

    clearTimeout(timeoutId);

    if (!upstreamRes.ok) {
      return new Response(
        JSON.stringify({ error: `Upstream returned ${upstreamRes.status}` }),
        {
          status: 502,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        }
      );
    }

    const declaredLength = Number(upstreamRes.headers.get('content-length') || 0);
    if (declaredLength > MAX_PDF_BYTES) {
      return new Response(
        JSON.stringify({
          error: `PDF exceeds maximum allowed size of ${MAX_PDF_BYTES / (1024 * 1024)} MB`,
        }),
        {
          status: 413,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        }
      );
    }

    const reader = upstreamRes.body?.getReader();
    if (!reader) {
      return new Response(JSON.stringify({ error: 'Empty upstream body' }), {
        status: 502,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const chunks = [];
    let totalBytes = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_PDF_BYTES) {
        await reader.cancel();
        return new Response(
          JSON.stringify({
            error: `PDF exceeds maximum allowed size of ${MAX_PDF_BYTES / (1024 * 1024)} MB`,
          }),
          {
            status: 413,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          }
        );
      }
      chunks.push(value);
    }

    const combined = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }

    const contentType = (upstreamRes.headers.get('content-type') || '').toLowerCase();
    const looksLikePdf =
      contentType.includes('application/pdf') ||
      parsedTarget.pathname.toLowerCase().endsWith('.pdf') ||
      startsWithPdfHeader(combined);

    if (!looksLikePdf || !startsWithPdfHeader(combined)) {
      return new Response(JSON.stringify({ error: 'Target resource is not a valid PDF' }), {
        status: 415,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    return new Response(combined, {
      status: 200,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/pdf',
        'Content-Length': String(combined.byteLength),
        'Cache-Control': 'no-store, private',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (err) {
    clearTimeout(timeoutId);
    const isTimeout = err?.name === 'AbortError';
    return new Response(
      JSON.stringify({
        error: isTimeout ? 'Upstream PDF request timed out' : 'Failed to proxy PDF',
      }),
      {
        status: isTimeout ? 504 : 502,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      }
    );
  }
}