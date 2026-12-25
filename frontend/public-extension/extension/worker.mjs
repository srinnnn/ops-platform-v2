import {installWorker} from './sdk/index.mjs';
import {modules} from './modules.mjs';

installWorker(globalThis.chrome, {modules});
