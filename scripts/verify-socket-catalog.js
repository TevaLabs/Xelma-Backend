#!/usr/bin/env node
/**
 * Socket.IO event catalog drift checker (Issue #1156).
 *
 * Parses the `ServerToClientEvents` interface in src/types/socket-events.ts
 * and compares it with docs/socket-events.json. Fails (exit 1) when:
 *   - a ServerToClientEvents key is missing from the catalog,
 *   - the catalog lists an event that no longer exists in the interface,
 *   - a catalog entry's payload type disagrees with the interface signature,
 *   - the catalog has duplicate event names or invalid shape.
 *
 * Usage:
 *   node scripts/verify-socket-catalog.js
 *   npm run check:socket-catalog
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const TYPES_PATH = path.join(ROOT, 'src', 'types', 'socket-events.ts');
const CATALOG_PATH = path.join(ROOT, 'docs', 'socket-events.json');

/**
 * Extracts `{ name, payloadType }` entries from the ServerToClientEvents
 * interface body. Signatures are expected to be one-liners of the form
 * `'event:name': (data: PayloadType) => void;`.
 */
function parseServerToClientEvents(source) {
  const interfaceMatch = source.match(/export\s+interface\s+ServerToClientEvents\s*\{/);
  if (!interfaceMatch) {
    throw new Error('Could not find `export interface ServerToClientEvents` in src/types/socket-events.ts');
  }

  const bodyStart = interfaceMatch.index + interfaceMatch[0].length;
  const bodyEnd = source.indexOf('\n}', bodyStart);
  if (bodyEnd === -1) {
    throw new Error('Could not find the closing brace of ServerToClientEvents');
  }
  const body = source.slice(bodyStart, bodyEnd);

  const events = [];
  const signaturePattern =
    /^\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z_$][\w$]*))\s*:\s*\(([^)]*)\)\s*=>/gm;
  let match;
  while ((match = signaturePattern.exec(body)) !== null) {
    const name = match[1] || match[2] || match[3];
    const params = match[4].trim();
    let payloadType = null;
    if (params) {
      // Take the type annotation of the first parameter, e.g. `data: FooPayload`.
      const paramMatch = params.match(/^[A-Za-z_$][\w$]*\??\s*:\s*(.+)$/);
      payloadType = paramMatch ? paramMatch[1].trim() : null;
    }
    events.push({ name, payloadType });
  }
  return events;
}

function main() {
  const errors = [];

  if (!fs.existsSync(TYPES_PATH)) {
    console.error(`[ERROR] Missing ${path.relative(ROOT, TYPES_PATH)}`);
    process.exit(1);
  }
  if (!fs.existsSync(CATALOG_PATH)) {
    console.error(`[ERROR] Missing ${path.relative(ROOT, CATALOG_PATH)}`);
    process.exit(1);
  }

  let source;
  let catalog;
  try {
    source = fs.readFileSync(TYPES_PATH, 'utf8');
  } catch (err) {
    console.error(`[ERROR] Could not read src/types/socket-events.ts: ${err.message}`);
    process.exit(1);
  }
  try {
    catalog = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));
  } catch (err) {
    console.error(`[ERROR] docs/socket-events.json is not valid JSON: ${err.message}`);
    process.exit(1);
  }

  if (!Array.isArray(catalog.events)) {
    console.error('[ERROR] docs/socket-events.json must contain an `events` array');
    process.exit(1);
  }

  const interfaceEvents = parseServerToClientEvents(source);
  if (interfaceEvents.length === 0) {
    console.error('[ERROR] Parsed zero events from ServerToClientEvents — parser needs updating');
    process.exit(1);
  }

  const catalogByEvent = new Map();
  for (const entry of catalog.events) {
    if (!entry || typeof entry.name !== 'string' || !entry.name.trim()) {
      errors.push('[INVALID] Catalog entry is missing a non-empty `name`');
      continue;
    }
    if (typeof entry.description !== 'string' || !entry.description.trim()) {
      errors.push(`[INVALID] Catalog entry "${entry.name}" is missing a description`);
    }
    if (entry.payload !== null && typeof entry.payload !== 'string') {
      errors.push(`[INVALID] Catalog entry "${entry.name}" must have a string (or null) \`payload\` type`);
    }
    if (catalogByEvent.has(entry.name)) {
      errors.push(`[DUPLICATE] Catalog lists "${entry.name}" more than once`);
    }
    catalogByEvent.set(entry.name, entry);
  }

  const interfaceByName = new Map(interfaceEvents.map(e => [e.name, e]));

  for (const { name, payloadType } of interfaceEvents) {
    const entry = catalogByEvent.get(name);
    if (!entry) {
      errors.push(
        `[MISSING] ServerToClientEvents key "${name}" is missing from docs/socket-events.json`
      );
      continue;
    }
    const catalogPayload = entry.payload ?? null;
    if (payloadType !== null && catalogPayload !== payloadType) {
      errors.push(
        `[PAYLOAD DRIFT] "${name}" has payload type "${catalogPayload}" in the catalog ` +
          `but "${payloadType}" in ServerToClientEvents`
      );
    }
  }

  for (const name of catalogByEvent.keys()) {
    if (!interfaceByName.has(name)) {
      errors.push(
        `[STALE] Catalog event "${name}" is not defined in ServerToClientEvents`
      );
    }
  }

  if (errors.length > 0) {
    console.error('Socket.IO event catalog drift detected:');
    for (const err of errors) console.error(`  ${err}`);
    console.error(
      'Update docs/socket-events.json to match src/types/socket-events.ts, or fix the interface.'
    );
    process.exit(1);
  }

  console.log(
    `Socket.IO event catalog OK (${interfaceEvents.length} server-to-client events match src/types/socket-events.ts)`
  );
}

main();
