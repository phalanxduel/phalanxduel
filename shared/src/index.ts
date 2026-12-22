/**
 * Copyright © 2026 Mike Hall
 * Licensed under the GNU Affero General Public License v3.0.
 */

export * from './schema.js';
export * from './constants.js';
export type * from './types.js';
export * from './telemetry.js';
export * from './achievements-metadata.js';
export * from './gamertag.js';
export * from './combat-resolution.js';
export * from './calculation-provenance.js';
export * from './phase.js';
export * from './reliable-channel.js';
export * from './protocol.js';
export * from './ed25519.js';

// hash.ts uses node:crypto and is not browser-safe.
// Import directly: import { computeStateHash } from '@phalanxduel/shared/hash'
