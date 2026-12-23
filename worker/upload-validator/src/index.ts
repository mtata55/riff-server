/**
 * Cloudflare Worker: Upload Validator
 * Intercepts PUT requests to R2, checks magic bytes, blocks executables.
 */

interface Env {
  MEDIA_BUCKET: R2Bucket;
}

const MAX_SIZE = 25 * 1024 * 1024; // 25MB

// Magic byte signatures for blocked executable formats
const BLOCKED_SIGNATURES: { name: string; bytes: number[] }[] = [
  { name: 'ELF', bytes: [0x7f, 0x45, 0x4c, 0x46] },           // Linux executables
  { name: 'PE/MZ', bytes: [0x4d, 0x5a] },                       // Windows .exe/.dll
  { name: 'Mach-O 32', bytes: [0xfe, 0xed, 0xfa, 0xce] },      // macOS 32-bit
  { name: 'Mach-O 64', bytes: [0xfe, 0xed, 0xfa, 0xcf] },      // macOS 64-bit
  { name: 'Mach-O universal', bytes: [0xca, 0xfe, 0xba, 0xbe] }, // macOS universal
  { name: 'MSI', bytes: [0xd0, 0xcf, 0x11, 0xe0] },            // .msi / OLE compound
];

// Text-based script signatures (checked as UTF-8)
const BLOCKED_TEXT_PREFIXES = ['#!/', '@echo off', 'powershell'];

function isBlocked(header: Uint8Array): { blocked: boolean; reason?: string } {
  // Binary signature check
  for (const sig of BLOCKED_SIGNATURES) {
    if (sig.bytes.every((b, i) => header[i] === b)) {
      return { blocked: true, reason: `Blocked: ${sig.name} executable detected` };
    }
  }

  // Text-based script check
  const text = new TextDecoder().decode(header.slice(0, 64)).toLowerCase();
  for (const prefix of BLOCKED_TEXT_PREFIXES) {
    if (text.startsWith(prefix)) {
      return { blocked: true, reason: `Blocked: script file detected (${prefix})` };
    }
  }

  return { blocked: false };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method !== 'PUT') {
      return new Response('Method not allowed', { status: 405 });
    }

    const url = new URL(request.url);
    const key = url.pathname.slice(1); // Remove leading /

    if (!key) {
      return new Response('Missing object key', { status: 400 });
    }

    // Size check from Content-Length header
    const contentLength = parseInt(request.headers.get('content-length') || '0');
    if (contentLength > MAX_SIZE) {
      return new Response(`File too large: ${(contentLength / 1024 / 1024).toFixed(1)}MB exceeds 25MB limit`, {
        status: 413,
      });
    }

    // Read first 4KB for magic byte inspection, then pass full body to R2
    const body = await request.arrayBuffer();

    if (body.byteLength > MAX_SIZE) {
      return new Response(`File too large: ${(body.byteLength / 1024 / 1024).toFixed(1)}MB exceeds 25MB limit`, {
        status: 413,
      });
    }

    const header = new Uint8Array(body.slice(0, 4096));
    const check = isBlocked(header);
    if (check.blocked) {
      return new Response(check.reason || 'File type not allowed', { status: 403 });
    }

    // Pass through to R2
    const contentType = request.headers.get('content-type') || 'application/octet-stream';
    await env.MEDIA_BUCKET.put(key, body, {
      httpMetadata: { contentType },
    });

    return new Response('OK', { status: 200 });
  },
};
