import { spawnSync } from 'node:child_process';

process.stdout.write('WARNING: this live-only test creates a real GH₵1 ShinobiPay payment and waits for approval.\n');
process.stdout.write('It is never run by the normal unit-test or lint scripts.\n');
const result = spawnSync(process.execPath, [
  '--experimental-strip-types',
  '--test',
  'server/shinobipay.live.test.ts',
], {
  stdio: 'inherit',
  env: { ...process.env, RUN_SHINOBIPAY_LIVE_TEST: 'true' },
});
process.exit(result.status ?? 1);
