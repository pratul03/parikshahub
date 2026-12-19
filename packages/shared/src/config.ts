const DEV_JWT_SECRET = 'parikshahub-dev-jwt-secret-2026';
const DEV_GATEWAY_SECRET = 'parikshahub-dev-gateway-secret-2026';
const DEV_HMAC_SECRET = 'parikshahub-dev-hmac-secret-2026';

function parseDemoUsers(raw: string): Record<string, string> {
  const users: Record<string, string> = {};
  for (const pair of raw.split(',')) {
    const idx = pair.indexOf(':');
    if (idx > 0) users[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
  }
  return users;
}

export const config = {
  databaseUrl: process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/parikshahub',
  redisUrl: process.env.REDIS_URL || 'redis://localhost:6379',
  s3Endpoint: process.env.S3_ENDPOINT || 'http://localhost:4006/s3',
  s3Bucket: process.env.S3_BUCKET || 'parikshahub',
  s3AccessKey: process.env.S3_ACCESS_KEY || 'minioadmin',
  s3SecretKey: process.env.S3_SECRET_KEY || 'minioadmin',
  hmacSecret: process.env.HMAC_SECRET || DEV_HMAC_SECRET,
  jwtSecret: process.env.JWT_SECRET || DEV_JWT_SECRET,
  gatewaySecret: process.env.GATEWAY_SECRET || DEV_GATEWAY_SECRET,
  /**
   * Staff demo accounts, "username:password" pairs separated by commas. The
   * username is also the role (controller, admin, helpdesk). Override on any
   * shared deployment with DEMO_USERS.
   */
  demoUsers: parseDemoUsers(
    process.env.DEMO_USERS || 'controller:controller-demo-2026,admin:admin-demo-2026,helpdesk:helpdesk-demo-2026'
  ),
  services: {
    application: process.env.APPLICATION_SERVICE_URL || 'http://localhost:4001',
    allocation: process.env.ALLOCATION_SERVICE_URL || 'http://localhost:4002',
    scoring: process.env.SCORING_SERVICE_URL || 'http://localhost:4003',
    notification: process.env.NOTIFICATION_SERVICE_URL || 'http://localhost:4004',
    readModel: process.env.READ_MODEL_SERVICE_URL || 'http://localhost:4005',
    simulators: process.env.SIMULATORS_URL || 'http://localhost:4006',
  },
};

/** True when a signing secret is still the public development default. */
export function usingDevSecrets(): boolean {
  return (
    config.jwtSecret === DEV_JWT_SECRET ||
    config.gatewaySecret === DEV_GATEWAY_SECRET ||
    config.hmacSecret === DEV_HMAC_SECRET
  );
}

if (usingDevSecrets()) {
  if (process.env.REQUIRE_SECRETS === '1') {
    // A public deployment with the secrets from the public repository would
    // let anyone mint an admin token. Refuse to start.
    console.error('FATAL: JWT_SECRET, GATEWAY_SECRET and HMAC_SECRET must be set (REQUIRE_SECRETS=1).');
    process.exit(1);
  }
}
