#!/usr/bin/env node
// Builds docs/index.html, the static demo for GitHub Pages: the terminal page with the
// engine inlined. With no server behind it, the page runs the engine in the browser.
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { buildPage } from '../src/server.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const out = path.join(root, 'docs', 'index.html');
const page = buildPage();
mkdirSync(path.dirname(out), { recursive: true });
writeFileSync(out, page);
console.log(`wrote docs/index.html (${(Buffer.byteLength(page) / 1024).toFixed(1)} KB)`);
