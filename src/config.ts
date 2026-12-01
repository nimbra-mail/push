/** Server configuration, read once from the environment. */
export interface Config {
  apnsKeyId: string;
  apnsTeamId: string;
  apnsTopic: string;
  apnsPrivateKey: string;
  upstashUrl: string;
  upstashToken: string;
  addressHmacKey: string;
  googleClientIds: string[];
  pubsubAudience: string;
  pubsubServiceAccount: string;
  publicBaseUrl: string;
}

export class ConfigError extends Error {
  override name = 'ConfigError';
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new ConfigError(`missing ${name}`);
  return value;
}

/** The first of `names` that is set: the Vercel Upstash integration names its variables `KV_*`. */
function oneOf(env: NodeJS.ProcessEnv, ...names: string[]): string {
  for (const name of names) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  throw new ConfigError(`missing ${names.join(' or ')}`);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const addressHmacKey = required(env, 'ADDRESS_HMAC_KEY');
  if (addressHmacKey.length < 32) throw new ConfigError('ADDRESS_HMAC_KEY is too short');
  const googleClientIds = required(env, 'GOOGLE_CLIENT_IDS')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  if (googleClientIds.length === 0) throw new ConfigError('GOOGLE_CLIENT_IDS is empty');
  const publicBaseUrl = required(env, 'PUBLIC_BASE_URL').replace(/\/+$/, '');
  if (!publicBaseUrl.startsWith('https://')) throw new ConfigError('PUBLIC_BASE_URL must be https');
  return {
    apnsKeyId: required(env, 'APNS_KEY_ID'),
    apnsTeamId: required(env, 'APNS_TEAM_ID'),
    apnsTopic: required(env, 'APNS_TOPIC'),
    // Vercel env values often carry the PEM with escaped newlines.
    apnsPrivateKey: required(env, 'APNS_PRIVATE_KEY').replace(/\\n/g, '\n'),
    upstashUrl: oneOf(env, 'KV_REST_API_URL', 'UPSTASH_REDIS_REST_URL'),
    upstashToken: oneOf(env, 'KV_REST_API_TOKEN', 'UPSTASH_REDIS_REST_TOKEN'),
    addressHmacKey,
    googleClientIds,
    pubsubAudience: required(env, 'PUBSUB_AUDIENCE'),
    pubsubServiceAccount: required(env, 'PUBSUB_SERVICE_ACCOUNT').toLowerCase(),
    publicBaseUrl,
  };
}
