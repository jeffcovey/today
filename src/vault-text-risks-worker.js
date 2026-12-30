/** What `addedRisk` says of a new file's text, away from the main thread: see `riskOfNewText`. */

import { parentPort, workerData } from 'worker_threads';
import { addedRisk } from './vault-text-risks.js';

parentPort.postMessage(addedRisk('', workerData));
