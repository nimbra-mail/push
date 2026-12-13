import { randomBytes, randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { postAccounts } from '../src/routes/accounts.js';
import { postDevices } from '../src/routes/devices.js';
import {
  ADDRESS,
  CONFIG,
  GMAIL_TOKEN,
  GRAPH_TOKEN,
  deviceRequest,
  jsonResponse,
  newDevice,
  tokeninfoOk,
  type TestDeps,
  type TestDevice,
} from './helpers.js';

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

export async function registerDevice(
  deps: TestDeps,
  device: TestDevice = newDevice(),
  gmailMode: 'background' | 'alert' = 'background',
): Promise<TestDevice> {
  const res = await postDevices(
    deviceRequest('POST', '/v1/devices', device, { apnsToken: device.apnsToken, env: 'sandbox', gmailMode }),
    deps,
  );
  expect(res.status).toBe(204);
  return device;
}

export async function registerGmail(
  deps: TestDeps,
  device: TestDevice,
  hint = 'acct-1',
  email = ADDRESS,
  folders?: 'inbox' | 'all',
): Promise<{ watch: string }> {
  deps.fetch.mockResolvedValueOnce(tokeninfoOk({ email: email.toLowerCase() }));
  const res = await postAccounts(
    deviceRequest('POST', '/v1/accounts', device, {
      provider: 'gmail',
      email,
      accessToken: GMAIL_TOKEN,
      hint,
      expiresAt: deps.clock.now + 7 * DAY,
      ...(folders ? { folders } : {}),
    }),
    deps,
  );
  expect(res.status).toBe(200);
  return (await res.json()) as { watch: string };
}

export interface GraphSub {
  subscriptionId: string;
  clientState: string;
}

export const INBOX_RESOURCE = "me/mailFolders('inbox')/messages";
export const MAILBOX_RESOURCE = 'me/messages';

export async function registerGraph(
  deps: TestDeps,
  device: TestDevice,
  hint = 'acct-2',
  folders?: 'inbox' | 'all',
  subscriptionId: string = randomUUID(),
): Promise<GraphSub> {
  const sub = { subscriptionId, clientState: randomBytes(32).toString('base64url') };
  deps.fetch.mockResolvedValueOnce(
    jsonResponse(200, {
      id: sub.subscriptionId,
      resource: folders === 'all' ? MAILBOX_RESOURCE : INBOX_RESOURCE,
      changeType: 'created',
      notificationUrl: `${CONFIG.publicBaseUrl}/v1/graph`,
      expirationDateTime: '2026-12-05T12:00:00Z',
    }),
  );
  const res = await postAccounts(
    deviceRequest('POST', '/v1/accounts', device, {
      provider: 'graph',
      subscriptionId: sub.subscriptionId,
      clientState: sub.clientState,
      accessToken: GRAPH_TOKEN,
      hint,
      expiresAt: deps.clock.now + 3 * DAY,
      ...(folders ? { folders } : {}),
    }),
    deps,
  );
  expect(res.status).toBe(204);
  return sub;
}

export function graphNotification(sub: GraphSub, messageId: string, clientState = sub.clientState): string {
  return JSON.stringify({
    value: [
      {
        subscriptionId: sub.subscriptionId,
        subscriptionExpirationDateTime: '2026-12-05T12:00:00Z',
        changeType: 'created',
        resource: `Users/abc/Messages/${messageId}`,
        resourceData: { '@odata.type': '#Microsoft.Graph.Message', id: messageId },
        clientState,
        tenantId: randomUUID(),
      },
    ],
  });
}
