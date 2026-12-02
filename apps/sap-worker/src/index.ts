import { HttpCloudQueue } from './cloud-client';
import { loadWorkerConfig } from './config';
import { MenuSync } from './menu-sync';
import { ServiceLayerClient } from './service-layer-client';
import { IntegrationWorker, jsonLogger } from './worker';

const config = loadWorkerConfig();
const cloud = new HttpCloudQueue(config.cloudApiUrl, config.workerToken, config.workerId);
const sl = new ServiceLayerClient(config.serviceLayer);
const worker = new IntegrationWorker(
  cloud,
  sl,
  { batchSize: config.batchSize, idlePollMs: config.idlePollMs },
  jsonLogger,
  new MenuSync(sl, cloud, config.menuSyncMs, jsonLogger),
);
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => worker.stop());
worker.run().then(() => process.exit(0));
