import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { requireAuth, requireCommunityMember, type AuthUser } from '../auth';
import { consumeRateLimit, enforceRateLimit } from '../security/rate-limit';
import { CommunityAuthService } from '../services/community-auth.service';
import { NotificationService } from '../services/notification.service';
import { prisma } from '../../db/prisma';
import { ProjectStatus, StorageProvider } from '@prisma/client';
import { DirectUploadService } from '../storage/direct-upload.service';

const router = new Hono<{ Variables: { user: AuthUser } }>();
const communityAuth = new CommunityAuthService();
const notifications = new NotificationService();
const directUploads = new DirectUploadService();
const emailSchema = z.object({ email: z.string().trim().email() });
const tokenSchema = z.object({ token: z.string().trim().min(32).max(256) });

router.post(
  '/auth/request-link',
  enforceRateLimit({ scope: 'community-access-ip', limit: 8, windowMs: 15 * 60_000 }),
  zValidator('json', emailSchema),
  async (c) => {
    const { email } = c.req.valid('json');
    const normalizedEmail = email.toLowerCase();
    const emailLimit = consumeRateLimit({
      key: `community-access-email:${normalizedEmail}`,
      limit: 3,
      windowMs: 15 * 60_000,
    });
    if (!emailLimit.allowed) {
      c.header('Retry-After', String(emailLimit.retryAfterSeconds));
      return c.json({ error: 'Too Many Requests', message: 'Muitas solicitações. Tente novamente mais tarde.' }, 429);
    }

    const access = await communityAuth.requestAccess(normalizedEmail);
    await notifications.sendCommunityAccessLink({ recipient: normalizedEmail, token: access.token });
    return c.json({ message: 'Se o endereço estiver correto, você receberá um link de acesso em instantes.' });
  },
);

router.post(
  '/auth/verify',
  enforceRateLimit({ scope: 'community-verify', limit: 12, windowMs: 15 * 60_000 }),
  zValidator('json', tokenSchema),
  async (c) => {
    const { token } = c.req.valid('json');
    const session = await communityAuth.verifyAccess(token);
    if (!session) {
      return c.json({ error: 'Unauthorized', message: 'Este link é inválido, expirou ou já foi utilizado.' }, 401);
    }
    return c.json({ data: session });
  },
);

router.get('/me', requireAuth, requireCommunityMember, async (c) => {
  const user = c.get('user');
  const profile = await communityAuth.getProfile(user.id);
  if (!profile) return c.json({ error: 'Not Found', message: 'Perfil não encontrado.' }, 404);
  return c.json({ data: profile });
});

// Only the account verified by the one-time email link can see submissions
// addressed to that email. Do not attach historical projects by name.
async function ownership(userId: string) {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true } });
  return { OR: [
    { createdById: userId },
    { createdById: null, submitterEmail: { equals: user.email, mode: 'insensitive' as const } },
  ] };
}

const ownProjectSelect = {
  id: true, slug: true, title: true, shortDescription: true, description: true,
  status: true, revision: true, updatedAt: true, createdAt: true, thumbnailUrl: true,
  submitterName: true, submitterEmail: true, submitterAvatarUrl: true, submitterAvatarColor: true,
  courseId: true, semesterId: true, className: true, tags: true,
  liveUrl: true, prototypeUrl: true, repositoryUrl: true, viewsCount: true, likesCount: true,
  course: { select: { name: true } }, semester: { select: { label: true } },
  contributors: { select: { id: true, name: true, email: true, roleInfo: true, avatarUrl: true, avatarColor: true } },
  presentation: { select: { type: true, url: true } },
  reviews: { orderBy: { createdAt: 'desc' as const }, take: 1, select: { decision: true, reason: true, createdAt: true } },
} as const;

const safeUrl = z.union([z.literal(''), z.string().trim().max(2048).url().refine((value) => new URL(value).protocol === 'https:', 'Use uma URL HTTPS válida.')]);
const uploadReference = z.object({ key: z.string().min(1).max(512), token: z.string().min(1).max(4096) }).strict();
const editSchema = z.object({
  revision: z.number().int().min(1),
  updatedAt: z.string().datetime(),
  title: z.string().trim().min(1).max(100),
  shortDescription: z.string().trim().min(10).max(255),
  description: z.string().trim().min(20).max(20000),
  submitterName: z.string().trim().min(2).max(120),
  tags: z.array(z.string().trim().min(1).max(40)).max(20),
  liveUrl: safeUrl, prototypeUrl: safeUrl, repositoryUrl: safeUrl,
  contributors: z.array(z.object({
    id: z.string().uuid().optional(), name: z.string().trim().min(2).max(120),
    email: z.union([z.literal(''), z.string().trim().email().max(180)]),
    roleInfo: z.string().trim().max(80),
  }).strict()).max(20),
  presentationUrl: safeUrl,
  thumbnailUpload: uploadReference.optional(),
  presentationUpload: uploadReference.optional(),
}).strict();

router.get('/projects', requireAuth, requireCommunityMember, async (c) => {
  const where = await ownership(c.get('user').id);
  const projects = await prisma.project.findMany({ where, select: ownProjectSelect, orderBy: { updatedAt: 'desc' }, take: 100 });
  return c.json({ data: projects });
});

router.patch('/projects/:id', requireAuth, requireCommunityMember,
  enforceRateLimit({ scope: 'community-project-edit', limit: 20, windowMs: 60_000 }),
  zValidator('json', editSchema), async (c) => {
    const user = c.get('user');
    const where = await ownership(user.id);
    const input = c.req.valid('json');
    const id = c.req.param('id');
    const project = await prisma.project.findFirst({ where: { id, ...where }, select: ownProjectSelect });
    if (!project) return c.json({ error: 'Not Found', message: 'Projeto não encontrado.' }, 404);
    if (project.status === ProjectStatus.REJECTED) return c.json({ error: 'Conflict', message: 'Projetos reprovados não podem ser editados.' }, 409);
    if (project.revision !== input.revision || project.updatedAt.toISOString() !== input.updatedAt) return c.json({ error: 'Conflict', message: 'O projeto foi atualizado. Recarregue a página antes de salvar.' }, 409);
    if (project.presentation && project.presentation.type !== 'PDF') {
      const pattern = project.presentation.type === 'CANVA' ? /^https:\/\/(www\.)?canva\.com\/design\/.+\/view/i : /^https:\/\/(www\.)?1drv\.ms\/p\/.+/i;
      if (!pattern.test(input.presentationUrl)) return c.json({ error: 'Bad Request', message: 'Informe um link válido para a apresentação.' }, 400);
    } else if (input.presentationUrl) return c.json({ error: 'Bad Request', message: 'Esta apresentação não aceita link.' }, 400);
    if (input.presentationUpload && project.presentation?.type !== 'PDF') return c.json({ error: 'Bad Request', message: 'O PDF só pode substituir uma apresentação em PDF.' }, 400);
    const ids = input.contributors.map((contributor) => contributor.id).filter((value): value is string => Boolean(value));
    if (new Set(ids).size !== ids.length || ids.some((value) => !project.contributors.some((existing) => existing.id === value))) return c.json({ error: 'Bad Request', message: 'Integrantes inválidos.' }, 400);

    // Validate signed references and object contents before the transaction;
    // unchanged files keep their existing keys and no binary crosses the API.
    const thumbnail = input.thumbnailUpload ? await directUploads.verify(input.thumbnailUpload, 'THUMBNAIL') : null;
    const pdf = input.presentationUpload ? await directUploads.verify(input.presentationUpload, 'PRESENTATION_PDF') : null;

    const updated = await prisma.$transaction(async (tx) => {
      const changed = await tx.project.updateMany({
        where: { id, ...where, revision: input.revision, status: { not: ProjectStatus.REJECTED }, updatedAt: new Date(input.updatedAt) },
        data: { title: input.title, shortDescription: input.shortDescription, description: input.description,
          submitterName: input.submitterName, tags: input.tags, liveUrl: input.liveUrl || null,
          prototypeUrl: input.prototypeUrl || null, repositoryUrl: input.repositoryUrl || null,
          ...(thumbnail ? { thumbnailUrl: thumbnail.url, thumbnailStorageProvider: StorageProvider.CLOUDFLARE_R2, thumbnailStorageKey: thumbnail.key } : {}),
          status: ProjectStatus.PENDING_REVIEW, publishedAt: null, isFeatured: false, revision: { increment: 1 } },
      });
      if (!changed.count) return null;
      await tx.projectContributor.deleteMany({ where: { projectId: id, id: { notIn: ids } } });
      for (const contributor of input.contributors) {
        const data = { name: contributor.name, email: contributor.email || null, roleInfo: contributor.roleInfo || null };
        if (contributor.id) await tx.projectContributor.update({ where: { id: contributor.id }, data });
        else await tx.projectContributor.create({ data: { ...data, projectId: id } });
      }
      if (project.presentation && project.presentation.type !== 'PDF') {
        await tx.projectPresentation.update({ where: { projectId: id }, data: { url: input.presentationUrl } });
      } else if (pdf) {
        await tx.projectPresentation.update({ where: { projectId: id }, data: { url: pdf.url, storageProvider: StorageProvider.CLOUDFLARE_R2, storageKey: pdf.key, contentType: pdf.contentType, sizeBytes: pdf.sizeBytes } });
      }
      await tx.projectAccessToken.updateMany({ where: { projectId: id, usedAt: null }, data: { usedAt: new Date() } });
      return tx.project.findUnique({ where: { id }, select: ownProjectSelect });
    });
    if (!updated) return c.json({ error: 'Conflict', message: 'O projeto mudou durante a edição. Recarregue e tente novamente.' }, 409);
    return c.json({ data: updated, message: 'Projeto enviado novamente para análise.' });
  });

export const communityRoutes = router;
