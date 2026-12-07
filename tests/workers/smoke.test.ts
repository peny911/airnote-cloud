import { describe, expect, it } from 'vitest';
import { api, setupAdmin } from './helpers';

describe('Cloudflare DO smoke', () => {
  it('serves portal with ws transport and supports first-run setup', async () => {
    const portal = await (await api('/api/portal')).json<{ initialized: boolean; realtimeTransport: string }>();
    expect(portal).toMatchObject({ initialized: false, realtimeTransport: 'ws' });
    const session = await setupAdmin();
    const nb = await (await api('/api/notebooks', { session })).json<{ notebooks: Array<{ name: string }> }>();
    expect(nb.notebooks.map((n) => n.name)).toEqual(['我的笔记本']);
  });
});
