import { S3Client, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

const BLOCKED_EXTENSIONS = new Set([
  '.exe', '.bat', '.cmd', '.sh', '.msi', '.scr', '.pif', '.com',
  '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh', '.ps1', '.psm1',
]);

// security audit finding #11: HTML and SVG uploads enable XSS on the R2 origin.
// Allowlist of safe content types — anything not on this list is rejected at
// upload time. SVG is deliberately excluded (can contain <script> and event
// handlers). HTML is excluded (direct XSS vector).
const ALLOWED_CONTENT_TYPES = new Set([
  // Images (no SVG)
  'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp',
  // Documents
  'application/pdf',
  // Video
  'video/mp4', 'video/webm',
  // Audio
  'audio/mpeg', 'audio/wav', 'audio/ogg',
  // Text (no HTML)
  'text/plain', 'text/markdown', 'text/csv',
  // Data
  'application/json', 'application/xml',
  // Archives
  'application/zip',
  // Office
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  // Fallback for unknown-but-not-dangerous types
  'application/octet-stream',
]);

const MAX_FILE_SIZE = 25 * 1024 * 1024; // 25MB

let _client: S3Client | null = null;

function getEnv() {
  return {
    accountId: process.env.R2_ACCOUNT_ID || '',
    accessKeyId: process.env.R2_ACCESS_KEY_ID || '',
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY || '',
    bucket: process.env.R2_BUCKET_NAME || 'riff-media',
  };
}

export function isR2Configured(): boolean {
  const env = getEnv();
  return !!(env.accountId && env.accessKeyId && env.secretAccessKey);
}

function getClient(): S3Client {
  if (_client) return _client;
  const env = getEnv();
  _client = new S3Client({
    region: 'auto',
    endpoint: `https://${env.accountId}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: env.accessKeyId,
      secretAccessKey: env.secretAccessKey,
    },
  });
  return _client;
}

export function validateFile(filename: string, contentType: string, size: number): string | null {
  const ext = filename.lastIndexOf('.') >= 0 ? filename.slice(filename.lastIndexOf('.')).toLowerCase() : '';
  if (BLOCKED_EXTENSIONS.has(ext)) {
    return `File type "${ext}" is not allowed.`;
  }
  if (!ALLOWED_CONTENT_TYPES.has(contentType)) {
    return `Content type "${contentType}" is not allowed. HTML and SVG are blocked to prevent cross-site scripting.`;
  }
  if (size > MAX_FILE_SIZE) {
    return `File too large (${(size / 1024 / 1024).toFixed(1)}MB). Max is 25MB.`;
  }
  if (size <= 0) {
    return 'File size must be greater than 0.';
  }
  return null;
}

export async function getUploadUrl(key: string, contentType: string): Promise<string> {
  const env = getEnv();
  const command = new PutObjectCommand({
    Bucket: env.bucket,
    Key: key,
    ContentType: contentType,
  });
  return getSignedUrl(getClient(), command, { expiresIn: 900 }); // 15 min
}

export async function getDownloadUrl(key: string): Promise<string> {
  const env = getEnv();
  const command = new GetObjectCommand({
    Bucket: env.bucket,
    Key: key,
  });
  return getSignedUrl(getClient(), command, { expiresIn: 3600 }); // 1 hour
}
