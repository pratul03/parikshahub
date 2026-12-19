import express from 'express';
import cors from 'cors';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  config,
  correlationMiddleware,
  createLogger,
  verifyHmac,
  authMiddleware,
  requireRole,
  signToken,
  signGatewayPayload,
  OPS_ROLES,
} from '@parikshahub/shared';

const SERVICE_NAME = 'simulators';
const PORT = Number(process.env.PORT || 4006);
const logger = createLogger(SERVICE_NAME);

const app = express();
app.use(cors());

// Raw body parser for local S3 compatibility
app.use('/s3', express.raw({ type: '*/*', limit: '20mb' }));
app.use(express.json({ limit: '10mb' }));
app.use(correlationMiddleware);
app.use(authMiddleware);

/** Vendor APIs (gateway, SMS, WhatsApp) are for ParikshaHub services and operators only. */
const vendorAuth = requireRole(...OPS_ROLES);

/**
 * The object store holds photos, answer sheets and admit cards (Invariant 10),
 * so it only answers requests signed with its access key, like S3 itself.
 * We check the SigV4 credential scope names our access key; a stand-in for
 * full signature verification, but it shuts out anonymous reads.
 */
app.use('/s3', (req, res, next) => {
  const authz = req.header('authorization') || '';
  if (!authz.includes(`Credential=${config.s3AccessKey}/`)) {
    res.status(403).end();
    return;
  }
  next();
});

// ==================== FAULT SWITCHES ====================
export const faultConfig = {
  paymentTimeoutAndDuplicate: false,
  paymentDisagreeOnStatus: false,
  smsSilentDropRate: 0.02,
  smsDropNextCount: 0,
  downDepartments: [] as string[],
};

const paymentStore = new Map<string, { status: string; gatewayTxnId: string }>();
const smsStore = new Map<string, { phone: string; message: string; status: 'DELIVERED' | 'DROPPED' }>();
const whatsappStore = new Map<string, { phone: string; message: string; status: string }>();
const deptReceived = new Map<string, Array<{ receivedAt: string; signatureValid: boolean; payload: unknown }>>();
const smsTimestamps: number[] = [];
// Vendors dedupe on the client's reference, as real SMS/WhatsApp APIs do.
const smsByClientRef = new Map<string, string>();
const waByClientRef = new Map<string, string>();
const deptSeenDeliveryIds = new Set<string>();

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: SERVICE_NAME, timestamp: new Date().toISOString() });
});

app.get('/faults', (_req, res) => {
  res.json(faultConfig);
});

app.post('/faults', requireRole(...OPS_ROLES), (req, res) => {
  Object.assign(faultConfig, req.body);
  res.json(faultConfig);
});

// ==================== LOCAL S3-COMPATIBLE STORE ====================
const S3_DIR = path.resolve(process.cwd(), '.local-s3');
fs.mkdirSync(S3_DIR, { recursive: true });

app.head('/s3/:bucket', (req, res) => {
  const bDir = path.join(S3_DIR, req.params.bucket);
  if (fs.existsSync(bDir)) return res.status(200).end();
  return res.status(404).end();
});

app.put('/s3/:bucket', (req, res) => {
  const bDir = path.join(S3_DIR, req.params.bucket);
  fs.mkdirSync(bDir, { recursive: true });
  res.status(200).end();
});

function extractS3Key(req: express.Request): string {
  // req.path is /s3/<bucket>/<key...>
  const parts = req.path.split('/');
  return decodeURIComponent(parts.slice(3).join('/'));
}

app.put('/s3/:bucket/*', (req, res) => {
  const key = extractS3Key(req);
  const filePath = path.join(S3_DIR, req.params.bucket, key);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const body = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body || ''));
  fs.writeFileSync(filePath, body);
  res.status(200).setHeader('ETag', `"${randomUUID()}"`).end();
});

app.head('/s3/:bucket/*', (req, res) => {
  const key = extractS3Key(req);
  const filePath = path.join(S3_DIR, req.params.bucket, key);
  if (!fs.existsSync(filePath)) return res.status(404).end();
  res.status(200).end();
});

app.get('/s3/:bucket/*', (req, res) => {
  const key = extractS3Key(req);
  const filePath = path.join(S3_DIR, req.params.bucket, key);
  if (!fs.existsSync(filePath)) return res.status(404).end();
  res.sendFile(filePath);
});

// ==================== PAYMENT GATEWAY SIMULATOR ====================
app.post('/payment-gateway/pay', vendorAuth, async (req, res) => {
  const { paymentId, candidateId, callbackUrl } = req.body as {
    paymentId: string;
    candidateId: string;
    callbackUrl: string;
  };
  const gatewayTxnId = `GW-${randomUUID().slice(0, 10)}`;
  paymentStore.set(paymentId, {
    status: faultConfig.paymentDisagreeOnStatus ? 'FAILED' : 'SUCCESS',
    gatewayTxnId,
  });

  const sendCb = async () => {
    const body = JSON.stringify({ paymentId, candidateId, gatewayTxnId, status: 'SUCCESS' });
    await fetch(callbackUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-gateway-signature': signGatewayPayload(body) },
      body,
    }).catch(() => {});
  };

  await sendCb();
  if (faultConfig.paymentTimeoutAndDuplicate) {
    setTimeout(() => void sendCb(), 150);
  }

  res.json({ accepted: true, paymentId, gatewayTxnId });
});

app.get('/payment-gateway/status/:paymentId', vendorAuth, (req, res) => {
  const entry = paymentStore.get(req.params.paymentId);
  if (!entry) return res.json({ status: 'PENDING' });
  res.json(entry);
});

// ==================== SMS VENDOR SIMULATOR (100/sec + silent drops) ====================
app.post('/sms/send', vendorAuth, (req, res) => {
  const now = Date.now();
  while (smsTimestamps.length > 0 && now - smsTimestamps[0] > 1000) {
    smsTimestamps.shift();
  }
  if (smsTimestamps.length >= 100) {
    return res.status(429).json({ error: 'Rate limit exceeded: max 100 SMS/sec' });
  }
  smsTimestamps.push(now);

  const { phone, message, clientRef } = req.body as { phone: string; message: string; clientRef?: string };
  if (clientRef && smsByClientRef.has(clientRef)) {
    return res.json({ accepted: true, msgId: smsByClientRef.get(clientRef), duplicate: true });
  }
  const msgId = `SMS-${randomUUID().slice(0, 12)}`;
  if (clientRef) smsByClientRef.set(clientRef, msgId);
  let dropped = false;
  if (faultConfig.smsDropNextCount > 0) {
    faultConfig.smsDropNextCount--;
    dropped = true;
  } else if (Math.random() < faultConfig.smsSilentDropRate) {
    dropped = true;
  }

  smsStore.set(msgId, { phone, message, status: dropped ? 'DROPPED' : 'DELIVERED' });
  // Vendor always says accepted: true even when it silently drops!
  res.json({ accepted: true, msgId });
});

app.get('/sms/status/:msgId', vendorAuth, (req, res) => {
  const entry = smsStore.get(req.params.msgId);
  if (!entry) return res.status(404).json({ error: 'Not found' });
  res.json({ msgId: req.params.msgId, status: entry.status });
});

// ==================== WHATSAPP VENDOR SIMULATOR ====================
app.post('/whatsapp/send', vendorAuth, (req, res) => {
  const { phone, message, clientRef } = req.body as { phone: string; message: string; clientRef?: string };
  if (clientRef && waByClientRef.has(clientRef)) {
    return res.json({ accepted: true, msgId: waByClientRef.get(clientRef), status: 'DELIVERED', duplicate: true });
  }
  const msgId = `WA-${randomUUID().slice(0, 12)}`;
  if (clientRef) waByClientRef.set(clientRef, msgId);
  whatsappStore.set(msgId, { phone, message, status: 'DELIVERED' });
  res.json({ accepted: true, msgId, status: 'DELIVERED' });
});

// ==================== DEPARTMENT WEBHOOK RECEIVER ====================
app.post('/departments/:deptId/webhook', (req, res) => {
  const { deptId } = req.params;
  if (faultConfig.downDepartments.includes(deptId)) {
    return res.status(503).json({ error: `Department ${deptId} endpoint is temporarily down` });
  }
  const sigHeader = req.header('x-parikshahub-signature') || '';
  const sig = sigHeader.replace(/^sha256=/, '');
  const valid = verifyHmac(JSON.stringify(req.body), sig);
  if (!valid) {
    return res.status(401).json({ error: 'Invalid HMAC signature' });
  }
  const deliveryId = req.header('x-parikshahub-delivery-id') || '';
  if (deliveryId && deptSeenDeliveryIds.has(deliveryId)) {
    return res.json({ ok: true, deptId, verified: true, duplicate: true });
  }
  if (deliveryId) deptSeenDeliveryIds.add(deliveryId);
  if (!deptReceived.has(deptId)) deptReceived.set(deptId, []);
  deptReceived.get(deptId)!.push({
    receivedAt: new Date().toISOString(),
    signatureValid: true,
    payload: req.body,
  });
  res.json({ ok: true, deptId, verified: true });
});

app.get('/departments/:deptId/received', requireRole(...OPS_ROLES, 'helpdesk'), (req, res) => {
  res.json({ deptId: req.params.deptId, deliveries: deptReceived.get(req.params.deptId) || [] });
});

// ==================== SCANNING HUB SIMULATOR ====================
app.post('/scanning-hub/upload-batch', requireRole(...OPS_ROLES), async (req, res) => {
  const {
    hubId,
    batchChecksum,
    sheets,
    breakAfterChunk0 = false,
    uploadTwice = false,
  } = req.body as {
    hubId: string;
    batchChecksum: string;
    sheets: Array<Record<string, unknown>>;
    breakAfterChunk0?: boolean;
    uploadTwice?: boolean;
  };

  // The hub authenticates to ParikshaHub as itself, with the hub role.
  const hubHeaders = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${signToken({ sub: `hub:${hubId}`, role: 'hub' }, 3600)}`,
  };
  const mid = Math.ceil(sheets.length / 2);
  const chunks = [sheets.slice(0, mid), sheets.slice(mid)].filter((c) => c.length > 0);

  const initRes = await fetch(`${config.services.scoring}/scans/batches/init`, {
    method: 'POST',
    headers: hubHeaders,
    body: JSON.stringify({ hubId, batchChecksum, totalSheets: sheets.length }),
  });
  const batch = (await initRes.json()) as { id: string; uploaded_chunks?: number[] };

  // Upload chunk 0
  if (chunks[0]) {
    await fetch(`${config.services.scoring}/scans/batches/${batch.id}/chunk`, {
      method: 'POST',
      headers: hubHeaders,
      body: JSON.stringify({ chunkIndex: 0, sheets: chunks[0] }),
    });
  }

  if (breakAfterChunk0) {
    return res.status(206).json({
      simulatedBreak: true,
      batchId: batch.id,
      message: 'Network broke after chunk 0; call again with breakAfterChunk0=false to resume',
    });
  }

  for (let i = 1; i < chunks.length; i++) {
    await fetch(`${config.services.scoring}/scans/batches/${batch.id}/chunk`, {
      method: 'POST',
      headers: hubHeaders,
      body: JSON.stringify({ chunkIndex: i, sheets: chunks[i] }),
    });
  }

  await fetch(`${config.services.scoring}/scans/batches/${batch.id}/complete`, { method: 'POST', headers: hubHeaders });

  if (uploadTwice) {
    const dupInit = await fetch(`${config.services.scoring}/scans/batches/init`, {
      method: 'POST',
      headers: hubHeaders,
      body: JSON.stringify({ hubId, batchChecksum, totalSheets: sheets.length }),
    });
    const dupBatch = (await dupInit.json()) as { id: string; deduplicated: boolean };
    return res.json({ ok: true, batchId: batch.id, duplicateBatchDeduplicated: dupBatch.deduplicated });
  }

  res.json({ ok: true, batchId: batch.id });
});

app.listen(PORT, () => {
  logger.info(`${SERVICE_NAME} listening on port ${PORT}`);
});
