#!/usr/bin/env node
// Generate an ES256 keypair for the Riff OAuth server.
// Usage: node scripts/gen-jwt-keypair.mjs
//
// Prints the PEM blocks to stdout, then prints \n-escaped one-line versions
// suitable for pasting into a .env file.

import { generateKeyPair, exportPKCS8, exportSPKI } from 'jose';

const { privateKey, publicKey } = await generateKeyPair('ES256', { extractable: true });
const priv = await exportPKCS8(privateKey);
const pub = await exportSPKI(publicKey);

const escape = (s) => s.replace(/\n/g, '\\n');

process.stdout.write(`# Paste these into your .env (or set them in your deploy environment).
# Both keys are PEM-encoded; the .env values are \\n-escaped single lines.

RIFF_JWT_PRIVATE_KEY="${escape(priv).trim()}"
RIFF_JWT_PUBLIC_KEY="${escape(pub).trim()}"

# For reference, the unescaped PEM blocks:
# ${priv.split('\n').join('\n# ')}
# ${pub.split('\n').join('\n# ')}
`);
