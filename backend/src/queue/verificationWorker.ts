/**
 * Session verification worker (concurrency 1).
 *
 * Started by the API process (in-process worker mode) or by src/worker.ts when
 * RUN_WORKERS_SEPARATELY=true. Never imported by the agent boundary directly:
 * verification runs as queue work, not inside an HTTP request.
 */
import { sessionHealthService } from '../services/SessionHealthService';
import { redisBatchStore } from '../services/VerificationBatchService';
import { startVerificationWorker } from './verificationQueue';

const worker = startVerificationWorker({
  checkAccount: (accountId) => sessionHealthService.checkAccount(accountId),
  recordResult: (batchId, health) =>
    redisBatchStore.recordResult(batchId, health, new Date().toISOString()),
  recordFailure: (batchId) => redisBatchStore.recordFailure(batchId, new Date().toISOString()),
});

export default worker;
