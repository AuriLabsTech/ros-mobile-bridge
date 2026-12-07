// Worker-side setup: the library resolves `globalThis.WebSocket` at connect
// time, so every test worker needs the global installed (Node < 22 lacks it).
import { beforeEach } from 'vitest';
import { describeExecError } from './helpers/diagnostics';
import { fixtureDownReason } from './helpers/fixture';
import { ensureWebSocket } from './helpers/ws-global';

await ensureWebSocket();

// After a failed test, checks that the fixture container still runs; if it
// does not, adds the reason and the end of its log to that test's failure.
// Once per file: the tests after it fail for the same reason. Only after a
// failure, so a passing run spends no Docker call per test. An
// `onTestFailed` handler, not an `afterEach`: Vitest runs it after every
// `afterEach`, even one that threw, and a suite's own `afterEach` that execs
// into a dead container (`stopInBridge`) does throw.
let downReported = false;
beforeEach(({ onTestFailed }) => {
  onTestFailed(async () => {
    if (downReported) return;
    let reason: string | undefined;
    try {
      reason = await fixtureDownReason();
    } catch (err) {
      // Docker under load: say so, and check again after the next failure.
      throw new Error(`could not check the fixture container: ${describeExecError(err)}`);
    }
    if (reason === undefined) return;
    downReported = true;
    throw new Error(reason);
  });
});
