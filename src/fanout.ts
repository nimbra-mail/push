import { isDeadToken, type Push } from './apns.js';
import type { Deps } from './deps.js';
import { errorOutcome, log } from './log.js';
import { forgetDevice, getDevice, type Device } from './store.js';

export interface Delivery {
  deviceId: string;
  /** Builds the push for this device (Gmail's shape depends on the device's mode). */
  push: (device: Device) => Push;
}

/**
 * Sends each delivery to its device. A device that no longer exists is reported back through
 * `onMissing` so the caller can drop the registration that pointed at it; a token Apple calls
 * dead takes its device and every registration with it.
 */
export async function fanOut(
  deps: Deps,
  provider: 'gmail' | 'graph',
  deliveries: Delivery[],
  onMissing: (deviceId: string) => Promise<void>,
): Promise<void> {
  const started = deps.now();
  let sent = 0;
  let failed = 0;
  await Promise.all(
    deliveries.map(async ({ deviceId, push }) => {
      try {
        const device = await getDevice(deps.kv, deviceId);
        if (!device) {
          await onMissing(deviceId);
          return;
        }
        const result = await deps.apns.send({ token: device.apnsToken, env: device.env }, push(device));
        if (result.status === 200) {
          sent += 1;
          return;
        }
        failed += 1;
        log({ event: 'apns', provider, outcome: `status.${result.status}`, apnsReason: result.reason });
        if (isDeadToken(result)) {
          await forgetDevice(deps.kv, deviceId, deps.now());
          log({ event: 'device_forgotten', provider, outcome: 'dead_token' });
        }
      } catch (error) {
        failed += 1;
        log({ event: 'apns', provider, outcome: errorOutcome(error) });
      }
    }),
  );
  log({ event: 'push', provider, outcome: failed > 0 ? 'partial' : 'ok', count: sent, ms: deps.now() - started });
}
