export const config = {
  databaseUrl: process.env.DATABASE_URL || 'postgres://pratulmakar@localhost:5432/parikshahub',
  redisUrl: process.env.REDIS_URL || 'redis://localhost:6379',
  s3Endpoint: process.env.S3_ENDPOINT || 'http://localhost:4006/s3',
  s3Bucket: process.env.S3_BUCKET || 'parikshahub',
  s3AccessKey: process.env.S3_ACCESS_KEY || 'minioadmin',
  s3SecretKey: process.env.S3_SECRET_KEY || 'minioadmin',
  hmacSecret: process.env.HMAC_SECRET || 'parikshahub-dev-hmac-secret-2026',
  jwtSecret: process.env.JWT_SECRET || 'parikshahub-dev-jwt-secret-2026',
  services: {
    application: process.env.APPLICATION_SERVICE_URL || 'http://localhost:4001',
    allocation: process.env.ALLOCATION_SERVICE_URL || 'http://localhost:4002',
    scoring: process.env.SCORING_SERVICE_URL || 'http://localhost:4003',
    notification: process.env.NOTIFICATION_SERVICE_URL || 'http://localhost:4004',
    readModel: process.env.READ_MODEL_SERVICE_URL || 'http://localhost:4005',
    simulators: process.env.SIMULATORS_URL || 'http://localhost:4006',
  },
};
