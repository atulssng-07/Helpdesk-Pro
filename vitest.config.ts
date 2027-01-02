import { defineConfig } from 'vitest/config';

const UNIT_TESTS = [
  'server/tests/runo-unit.test.ts',
  'server/tests/runo-live-transport.test.ts',
  'server/tests/graph.test.ts',
  'server/tests/sla-clock.test.ts',
  'server/tests/escalation-unit.test.ts',
  'server/tests/escalation-engine-unit.test.ts',
  'server/tests/escalation-phase4-unit.test.ts',
  'server/tests/escalation-hierarchy-v2-unit.test.ts',
  'server/tests/hotfix-lystloc-guard-unit.test.ts',
  'server/tests/runo-scheduler-lystloc-retry-unit.test.ts',
  'server/tests/dynamic-rbac-unit.test.ts',
  'server/tests/director-unit.test.ts',
  'server/tests/runo-bi-unit.test.ts',
  'server/tests/financial-bi-unit.test.ts',
  'server/tests/engineer-bi-unit.test.ts',
  'server/tests/employee-perf-unit.test.ts',
  'server/tests/recognition-unit.test.ts',
  'server/tests/action-centre-unit.test.ts',
];

// Pure unit tests run without PostgreSQL setup/resetDb; DB tests run serially
// against TEST_DATABASE_URL because every test resets the tables first.
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: UNIT_TESTS,
          testTimeout: 20_000,
        },
      },
      {
        test: {
          name: 'db',
          include: ['server/tests/**/*.test.ts'],
          exclude: UNIT_TESTS,
          globalSetup: ['server/tests/global-setup.ts'],
          setupFiles: ['server/tests/setup.ts'],
          fileParallelism: false,
          testTimeout: 20_000,
          hookTimeout: 30_000,
        },
      },
    ],
  },
});
