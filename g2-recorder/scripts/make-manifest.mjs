#!/usr/bin/env node
// Writes the Even Hub manifest (app.json) for packaging.
//
// The manifest must list the exact server address the app may call, and that
// address is personal, so it comes from the environment instead of the repo:
//   VITE_WORKER_URL   e.g. https://g2-recorder.<your-subdomain>.workers.dev
//   G2R_PACKAGE_ID    optional, default com.m3galedon.sessionrecorder
//   G2R_VERSION       optional, default the app's package.json version

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const appDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'app');
const pkg = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8'));

const raw = (process.env.VITE_WORKER_URL ?? '').trim();
let origin = '';
if (raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    console.error(`VITE_WORKER_URL is not a valid URL: ${raw}`);
    process.exit(1);
  }
  if (url.protocol !== 'https:') {
    console.error('VITE_WORKER_URL must be an https address for a packaged app.');
    process.exit(1);
  }
  origin = url.origin;
} else {
  console.warn('VITE_WORKER_URL is not set: the packaged app will not be allowed to reach any server.');
}

const packageId = (process.env.G2R_PACKAGE_ID ?? 'com.m3galedon.sessionrecorder').trim();
if (!/^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/.test(packageId)) {
  console.error(`G2R_PACKAGE_ID is not a valid package id: ${packageId}`);
  process.exit(1);
}

const manifest = {
  package_id: packageId,
  edition: '202601',
  name: 'Session Recorder',
  version: (process.env.G2R_VERSION ?? pkg.version).trim(),
  min_sdk_version: pkg.dependencies['@evenrealities/even_hub_sdk'].replace(/^[^\d]*/, ''),
  entrypoint: 'index.html',
  permissions: [
    {
      name: 'network',
      desc: 'Uploads the recording to your own server, which transcribes it and sends the transcript on.',
      whitelist: origin ? [origin] : [],
    },
    { name: 'g2-microphone', desc: 'Records the session through the microphones on the glasses.' },
    { name: 'phone-microphone', desc: 'Optional: records through the phone microphone instead of the glasses.' },
  ],
  supported_languages: ['en'],
};

const outDir = join(appDir, 'dist-manifest');
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'app.json'), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`Wrote dist-manifest/app.json (${manifest.package_id} ${manifest.version}, server: ${origin || 'none'})`);
