import { afterAll, afterEach, beforeEach } from 'vitest';
import { flushErrors } from '../src/errors/capture.js';
import { pool, resetDb } from './helpers.js';

beforeEach(async () => {
  await resetDb();
});

afterEach(async () => {
  // Drain queued Error Management writes before the next test truncates tables.
  await flushErrors();
});

afterAll(async () => {
  await flushErrors();
  await pool.end();
});
