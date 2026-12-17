import { describe, expect, it } from 'vitest';
import { facebookScopes } from './ingress.service.js';

describe('facebookScopes', () => {
  it('scopes a Messenger page entry and detects message event types', () => {
    const scopes = facebookScopes({
      object: 'page',
      entry: [
        {
          id: 'page-id',
          time: 1700000000,
          messaging: [
            {
              sender: { id: 'psid' },
              recipient: { id: 'page-id' },
              timestamp: 1700000000,
              message: { mid: 'mid-example', text: 'Hello' },
            },
          ],
        },
      ],
    });

    expect(scopes).toHaveLength(1);
    expect(scopes[0].eventTypes).toEqual([
      'messaging',
      'messaging:message',
    ]);
    expect(scopes[0].payload).toEqual({
      object: 'page',
      entry: [
        expect.objectContaining({
          id: 'page-id',
          messaging: expect.any(Array),
        }),
      ],
    });
  });

  it('detects postback, delivery, read, and standby events', () => {
    const scopes = facebookScopes({
      object: 'page',
      entry: [
        {
          id: 'page-id',
          messaging: [
            { postback: { payload: 'GET_STARTED' } },
            { delivery: { mids: ['mid-1'] } },
            { read: { watermark: 1700000000 } },
          ],
          standby: [{ sender: { id: 'psid' } }],
        },
      ],
    });

    expect(scopes[0].eventTypes).toEqual([
      'messaging',
      'standby',
      'messaging:postback',
      'messaging:delivery',
      'messaging:read',
    ]);
  });
});
