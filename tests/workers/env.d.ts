import type { WorkerEnv } from '../../src/server/adapters/cloudflare/env';

declare global {
  namespace Cloudflare {
    interface GlobalProps {
      mainModule: typeof import('../../src/server/worker');
      durableNamespaces: 'AirNoteDurableObject';
    }
    interface Env extends WorkerEnv {}
  }
}
