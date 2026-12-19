import express from 'express';
import cors from 'cors';
import {
  correlationMiddleware,
  createLogger,
  getPrisma,
  Prisma,
  getRedis,
  getVirtualNow,
  startStreamConsumer,
  withIdempotentEvent,
  getObjectBuffer,
  type EventEnvelope,
  authMiddleware,
  requireCandidateAccess,
  STAFF_ROLES,
} from '@parikshahub/shared';

const SERVICE_NAME = 'read-model-service';
const PORT = Number(process.env.PORT || 4005);
const logger = createLogger(SERVICE_NAME);
const prisma = getPrisma();
const redis = getRedis();

const app = express();
app.use(cors());
app.use(express.json());
app.use(correlationMiddleware);
app.use(authMiddleware);

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: SERVICE_NAME, timestamp: new Date().toISOString() });
});

app.get('/publication-status', async (_req, res) => {
  const now = await getVirtualNow();
  const meta = await prisma.publicationMeta.findUnique({ where: { id: 1 } });
  const publishAt = meta?.publishAt || null;
  const published = Boolean(publishAt && now.getTime() >= publishAt.getTime());
  res.json({
    published,
    latestRevision: meta?.latestRevision || 0,
    publishAt: publishAt ? publishAt.toISOString() : null,
    virtualNow: now.toISOString(),
  });
});

app.get('/admit-cards/:candidateId', requireCandidateAccess('candidateId'), async (req, res) => {
  const { candidateId } = req.params;

  const cached = await redis.get(`read:admit:${candidateId}`);
  if (cached) {
    return res.json(JSON.parse(cached));
  }

  const view = await prisma.admitCardView.findUnique({ where: { candidateId } });
  if (!view) return res.status(404).json({ error: 'Admit card record not found' });

  await redis.set(`read:admit:${candidateId}`, JSON.stringify(view), 'EX', 60);
  res.json(view);
});

app.get('/admit-cards/:candidateId/download', requireCandidateAccess('candidateId'), async (req, res) => {
  const { candidateId } = req.params;
  const view = await prisma.admitCardView.findUnique({
    where: { candidateId },
    select: { status: true, pdfS3Key: true },
  });
  if (!view) return res.status(404).json({ error: 'Not found' });
  if (view.status !== 'VALID' || !view.pdfS3Key) {
    return res.status(202).json({ status: view.status, message: 'Admit card not ready yet' });
  }
  const buf = await getObjectBuffer(view.pdfS3Key);
  res.setHeader('Content-Type', 'application/pdf');
  res.send(buf);
});

app.get('/qr/:token', async (req, res) => {
  const { token } = req.params;
  const cached = await redis.get(`read:qr:${token}`);
  if (cached) {
    return res.json(JSON.parse(cached));
  }
  const item = await prisma.qrRegistry.findUnique({ where: { qrToken: token } });
  if (!item) {
    return res.status(404).json({ valid: false, reason: 'QR_NOT_FOUND' });
  }
  // Public endpoint (anyone may check a QR): say whether the card is valid and
  // what it is for, but not who the candidate is beyond the printed roll number.
  const resp = {
    valid: item.isValid,
    type: item.type,
    invalidReason: item.invalidReason,
    metadata: item.metadata,
  };
  await redis.set(`read:qr:${token}`, JSON.stringify(resp), 'EX', 60);
  res.json(resp);
});

app.get('/results/:candidateId', requireCandidateAccess('candidateId'), async (req, res) => {
  const { candidateId } = req.params;

  const now = await getVirtualNow();

  let publishAtIso = await redis.get('read:publish_at');
  if (!publishAtIso) {
    const meta = await prisma.publicationMeta.findUnique({ where: { id: 1 } });
    if (meta?.publishAt) {
      publishAtIso = meta.publishAt.toISOString();
      await redis.set('read:publish_at', publishAtIso, 'EX', 30);
    }
  }

  if (!publishAtIso || now.getTime() < new Date(publishAtIso).getTime()) {
    return res.status(403).json({
      error: 'Results are not published yet',
      publishAt: publishAtIso || null,
      virtualNow: now.toISOString(),
    });
  }

  const cacheKey = `read:result:${candidateId}`;
  const cached = await redis.get(cacheKey);
  if (cached) {
    return res.json(JSON.parse(cached));
  }

  const revisions = await prisma.resultView.findMany({
    where: { candidateId },
    orderBy: { revisionNumber: 'desc' },
  });
  if (revisions.length === 0) {
    return res.status(404).json({ error: 'Result not found' });
  }

  const payload = {
    candidateId,
    latest: revisions[0],
    revisions,
  };
  await redis.set(cacheKey, JSON.stringify(payload), 'EX', 120);
  res.json(payload);
});

app.get('/merit', async (req, res) => {
  const now = await getVirtualNow();
  const meta = await prisma.publicationMeta.findUnique({ where: { id: 1 } });
  const publishAt = meta?.publishAt;
  if (!publishAt || now.getTime() < publishAt.getTime()) {
    return res.status(403).json({ error: 'Merit list not published yet' });
  }
  const meritList = await prisma.resultView.findMany({
    where: { revisionNumber: meta.latestRevision },
    orderBy: { rank: 'asc' },
    take: 200,
    select: {
      rollNumber: true,
      rank: true,
      normalisedMarks: true,
      wrongCount: true,
      departmentId: true,
      postName: true,
      selectionStatus: true,
      revisionNumber: true,
    },
  });
  // The public merit list is by roll number. Staff also get names and ids.
  if (req.auth && STAFF_ROLES.includes(req.auth.role)) {
    const named = await prisma.resultView.findMany({
      where: { revisionNumber: meta.latestRevision },
      orderBy: { rank: 'asc' },
      take: 200,
      select: { rollNumber: true, candidateId: true, candidateName: true },
    });
    const byRoll = new Map(named.map((n) => [n.rollNumber, n]));
    return res.json({
      revisionNumber: meta.latestRevision,
      meritList: meritList.map((m) => ({ ...m, ...byRoll.get(m.rollNumber) })),
    });
  }
  res.json({ revisionNumber: meta.latestRevision, meritList });
});

async function handleDomainEvent(envelope: EventEnvelope) {
  await withIdempotentEvent('read_svc', envelope.eventId, SERVICE_NAME, async (tx) => {
    if (envelope.eventType === 'CandidateRegistered') {
      const p = envelope.payload as {
        candidateId: string;
        rollNumber: string;
        name: string;
        photoKey: string;
      };
      await tx.admitCardView.createMany({
        data: [
          {
            candidateId: p.candidateId,
            rollNumber: p.rollNumber,
            candidateName: p.name,
            photoKey: p.photoKey,
            status: 'REGISTERED',
          },
        ],
        skipDuplicates: true,
      });
      await redis.del(`read:admit:${p.candidateId}`);
    } else if (envelope.eventType === 'CandidateAllocated') {
      const p = envelope.payload as {
        candidateId: string;
        centreId: string;
        shiftId: string;
        seatNumber: number;
      };
      const existing = await tx.admitCardView.findUnique({ where: { candidateId: p.candidateId } });
      if (existing) {
        await tx.admitCardView.update({
          where: { candidateId: p.candidateId },
          data: {
            status: existing.status === 'VALID' ? existing.status : 'ALLOCATED',
            centreId: p.centreId,
            shiftId: p.shiftId,
            seatNumber: p.seatNumber,
            updatedAt: new Date(),
          },
        });
      }
      await redis.del(`read:admit:${p.candidateId}`);
    } else if (envelope.eventType === 'AdmitCardInvalidated') {
      const p = envelope.payload as { candidateId: string; qrToken: string; version: number; reason: string };
      // Record the invalidation even if the "generated" event for this card has
      // not arrived yet, so a late AdmitCardGenerated cannot make it valid.
      await tx.qrRegistry.upsert({
        where: { qrToken: p.qrToken },
        update: { isValid: false, invalidReason: p.reason, updatedAt: new Date() },
        create: {
          qrToken: p.qrToken,
          candidateId: p.candidateId,
          type: 'ADMIT_CARD',
          isValid: false,
          invalidReason: p.reason,
          metadata: { version: p.version },
        },
      });
      // Only the card the view currently shows can be downgraded; an old
      // version's invalidation arriving after the new card must not hide it.
      await tx.admitCardView.updateMany({
        where: { candidateId: p.candidateId, version: { lte: p.version } },
        data: { status: 'REGENERATING', updatedAt: new Date() },
      });
      await redis.del(`read:qr:${p.qrToken}`, `read:admit:${p.candidateId}`);
    } else if (envelope.eventType === 'AdmitCardGenerated') {
      const p = envelope.payload as {
        candidateId: string;
        rollNumber: string;
        candidateName: string;
        photoKey: string;
        centreId: string;
        shiftId: string;
        seatNumber: number;
        qrToken: string;
        pdfS3Key: string;
        version: number;
      };
      const existingView = await tx.admitCardView.findUnique({ where: { candidateId: p.candidateId } });
      const isNewest = !existingView || p.version >= existingView.version;
      if (isNewest) {
        await tx.admitCardView.upsert({
          where: { candidateId: p.candidateId },
          update: {
            photoKey: p.photoKey,
            status: 'VALID',
            centreId: p.centreId,
            shiftId: p.shiftId,
            seatNumber: p.seatNumber,
            qrToken: p.qrToken,
            pdfS3Key: p.pdfS3Key,
            version: p.version,
            updatedAt: new Date(),
          },
          create: {
            candidateId: p.candidateId,
            rollNumber: p.rollNumber,
            candidateName: p.candidateName,
            photoKey: p.photoKey,
            status: 'VALID',
            centreId: p.centreId,
            shiftId: p.shiftId,
            seatNumber: p.seatNumber,
            qrToken: p.qrToken,
            pdfS3Key: p.pdfS3Key,
            version: p.version,
          },
        });
      }
      const metadata = {
        rollNumber: p.rollNumber,
        centreId: p.centreId,
        shiftId: p.shiftId,
        seatNumber: p.seatNumber,
        version: p.version,
      };
      const existingQr = await tx.qrRegistry.findUnique({ where: { qrToken: p.qrToken } });
      if (!existingQr) {
        await tx.qrRegistry.create({
          data: { qrToken: p.qrToken, candidateId: p.candidateId, type: 'ADMIT_CARD', isValid: true, metadata },
        });
      } else if (existingQr.isValid) {
        await tx.qrRegistry.update({ where: { qrToken: p.qrToken }, data: { metadata, updatedAt: new Date() } });
      }
      // An invalidated token stays invalid: invalidation is final.
      await redis.del(`read:admit:${p.candidateId}`, `read:qr:${p.qrToken}`);
    } else if (envelope.eventType === 'ResultPublished') {
      const p = envelope.payload as {
        candidateId: string;
        revisionNumber: number;
        rollNumber: string;
        candidateName: string;
        shiftId: string;
        rawMarks: number;
        normalisedMarks: number;
        rank: number;
        wrongCount: number;
        answerKeyVersion: number;
        normalisationVersion: number;
        revisionReason?: string;
        reason?: string;
        scoreTrace: Record<string, unknown>;
        departmentId: string | null;
        postName: string | null;
        selectionStatus: string;
        publishAt: string;
      };
      const pubDate = new Date(p.publishAt);
      const reason = p.revisionReason || p.reason || 'Published';
      await tx.resultView.upsert({
        where: { candidateId_revisionNumber: { candidateId: p.candidateId, revisionNumber: p.revisionNumber } },
        update: {
          normalisedMarks: p.normalisedMarks,
          rank: p.rank,
          reason,
          publishAt: pubDate,
        },
        create: {
          candidateId: p.candidateId,
          revisionNumber: p.revisionNumber,
          rollNumber: p.rollNumber,
          candidateName: p.candidateName,
          shiftId: p.shiftId,
          rawMarks: p.rawMarks,
          normalisedMarks: p.normalisedMarks,
          rank: p.rank,
          wrongCount: p.wrongCount,
          answerKeyVersion: p.answerKeyVersion,
          normalisationVersion: p.normalisationVersion,
          reason,
          scoreTrace: (p.scoreTrace || {}) as Prisma.InputJsonValue,
          departmentId: p.departmentId,
          postName: p.postName,
          selectionStatus: p.selectionStatus,
          publishAt: pubDate,
        },
      });
      const existingMeta = await tx.publicationMeta.findUnique({ where: { id: 1 } });
      await tx.publicationMeta.upsert({
        where: { id: 1 },
        update: {
          latestRevision: Math.max(existingMeta?.latestRevision || 0, p.revisionNumber),
          publishAt: pubDate,
          updatedAt: new Date(),
        },
        create: {
          id: 1,
          latestRevision: p.revisionNumber,
          publishAt: pubDate,
        },
      });
      await redis.set('read:publish_at', p.publishAt, 'EX', 60);
      await redis.del(`read:result:${p.candidateId}`);
    }
  });
}

async function start() {
  startStreamConsumer({
    groupName: 'read-svc-group',
    consumerName: `read-${process.pid}`,
    serviceName: SERVICE_NAME,
    shouldHandle: (t) =>
      [
        'CandidateRegistered',
        'CandidateAllocated',
        'AdmitCardInvalidated',
        'AdmitCardGenerated',
        'ResultPublished',
      ].includes(t),
    handler: handleDomainEvent,
  });

  app.listen(PORT, () => {
    logger.info(`${SERVICE_NAME} listening on port ${PORT}`);
  });
}

start().catch((err) => {
  logger.error('Failed to start read-model-service', { error: String(err) });
  process.exit(1);
});
