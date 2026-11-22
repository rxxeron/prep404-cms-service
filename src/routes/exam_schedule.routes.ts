import { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { Pool } from 'pg';
import { RedisService } from '../redis/redis.service';
import { requireStaffRole } from '../middleware/rbac.middleware';
import { sendInternalError } from '../services/http_errors';
import { invalidateExamCaches } from '../services/exam_cache.service';
import { generateForRule } from '../services/exam_scheduler.service';

export const ExamCategorySchema = z.object({
  slug: z.string().trim().regex(/^[a-z0-9_]{2,50}$/, 'Slug must be 2-50 lowercase letters, digits, or underscores.'),
  name: z.string().trim().min(2).max(120),
  placement: z.enum(['home_hero', 'arena', 'catalog', 'hidden']).default('catalog'),
  isRanked: z.boolean().default(true),
  maxAttempts: z.number().int().min(0).max(100).default(1),
  sortOrder: z.number().int().min(0).max(10000).default(100),
  isActive: z.boolean().default(true),
});

export const SectionQuotaSchema = z.object({
  subjectSlug: z.string().trim().min(1).max(80),
  count: z.number().int().min(1).max(200),
  name: z.string().trim().max(80).optional(),
});

export const ExamScheduleRuleSchema = z.object({
  name: z.string().trim().min(2).max(160),
  categorySlug: z.string().trim().regex(/^[a-z0-9_]{2,50}$/, 'Invalid category slug.'),
  targetUniversityId: z.string().uuid().optional().nullable(),
  track: z.string().trim().min(1).max(50).default('private_uni'),
  titleTemplate: z.string().trim().min(3).max(200),
  recurrence: z.enum(['daily', 'weekly']),
  daysOfWeek: z.array(z.number().int().min(0).max(6)).max(7).optional().nullable(),
  windowStart: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'windowStart must be HH:MM'),
  windowEnd: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'windowEnd must be HH:MM'),
  timezone: z.string().trim().min(1).max(64).default('Asia/Dhaka'),
  durationMinutes: z.number().int().min(1).max(300),
  totalMarks: z.number().positive().max(2000),
  negativeMark: z.number().min(0).max(100).default(0.25),
  questionCount: z.number().int().min(1).max(200).default(20),
  sectionQuotas: z.array(SectionQuotaSchema).min(1).max(20).optional().nullable(),
  generateDaysAhead: z.number().int().min(1).max(30).default(7),
  isActive: z.boolean().default(true),
}).superRefine((val, ctx) => {
  if (val.windowEnd <= val.windowStart) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['windowEnd'],
      message: 'windowEnd must be later than windowStart.',
    });
  }
  if (val.recurrence === 'weekly' && (!val.daysOfWeek || val.daysOfWeek.length === 0)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['daysOfWeek'],
      message: 'Weekly rules require at least one day in daysOfWeek (0-6).',
    });
  }
  if (val.negativeMark > val.totalMarks) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['negativeMark'],
      message: 'negativeMark cannot exceed totalMarks.',
    });
  }
  if (val.sectionQuotas && val.sectionQuotas.length > 0) {
    const quotaSum = val.sectionQuotas.reduce((sum, item) => sum + item.count, 0);
    if (quotaSum !== val.questionCount) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['sectionQuotas'],
        message: 'Sum of sectionQuotas counts must equal questionCount.',
      });
    }
  }
});

const UpdateExamScheduleRuleSchema = z.object({
  name: z.string().trim().min(2).max(160).optional(),
  categorySlug: z.string().trim().regex(/^[a-z0-9_]{2,50}$/).optional(),
  targetUniversityId: z.string().uuid().optional().nullable(),
  track: z.string().trim().min(1).max(50).optional(),
  titleTemplate: z.string().trim().min(3).max(200).optional(),
  recurrence: z.enum(['daily', 'weekly']).optional(),
  daysOfWeek: z.array(z.number().int().min(0).max(6)).max(7).optional().nullable(),
  windowStart: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
  windowEnd: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
  timezone: z.string().trim().min(1).max(64).optional(),
  durationMinutes: z.number().int().min(1).max(300).optional(),
  totalMarks: z.number().positive().max(2000).optional(),
  negativeMark: z.number().min(0).max(100).optional(),
  questionCount: z.number().int().min(1).max(200).optional(),
  sectionQuotas: z.array(SectionQuotaSchema).min(1).max(20).optional().nullable(),
  generateDaysAhead: z.number().int().min(1).max(30).optional(),
  isActive: z.boolean().optional(),
});

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function normalizeTimeToHHMM(t: string): string {
  return String(t).slice(0, 5);
}

export const examScheduleRoutes: FastifyPluginAsync<{ db: Pool; redis: RedisService }> = async (
  app: FastifyInstance,
  opts: { db: Pool; redis: RedisService },
) => {
  const { db, redis } = opts;

  const audit = async (
    client: any,
    actor: any,
    action: string,
    entityType: string,
    entityId: string | null,
    metadata: Record<string, unknown> = {},
  ) => {
    await client.query(
      `INSERT INTO public.staff_audit_logs (actor_email, actor_role, action, entity_type, entity_id, metadata)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
      [actor.email, actor.role, action, entityType, entityId, JSON.stringify(metadata)],
    );
  };

  // =========================================================================
  // 1. EXAM CATEGORIES
  // =========================================================================
  app.get(
    '/api/v1/management/exam-categories',
    { preHandler: [requireStaffRole(['setter', 'moderator', 'scheduler', 'super_admin'])] },
    async (_req, reply: FastifyReply) => {
      if (!db) return reply.status(503).send({ error: 'Database service unavailable' });
      try {
        const res = await db.query(`
          SELECT id, slug, name, placement, is_ranked AS "isRanked",
                 max_attempts AS "maxAttempts", sort_order AS "sortOrder",
                 is_active AS "isActive", created_at AS "createdAt", updated_at AS "updatedAt"
          FROM public.exam_categories
          ORDER BY sort_order ASC, name ASC
        `);
        return { success: true, count: res.rows.length, categories: res.rows };
      } catch (err) {
        return sendInternalError(reply, err);
      }
    },
  );

  app.post(
    '/api/v1/management/exam-categories',
    { preHandler: [requireStaffRole(['scheduler', 'super_admin'])] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const parse = ExamCategorySchema.safeParse(req.body);
      if (!parse.success) return reply.status(400).send({ error: parse.error.errors[0].message });
      if (!db) return reply.status(503).send({ error: 'Database service unavailable' });

      const d = parse.data;
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const res = await client.query(
          `INSERT INTO public.exam_categories (slug, name, placement, is_ranked, max_attempts, sort_order, is_active, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, now())
           ON CONFLICT (slug) DO UPDATE SET
             name = EXCLUDED.name,
             placement = EXCLUDED.placement,
             is_ranked = EXCLUDED.is_ranked,
             max_attempts = EXCLUDED.max_attempts,
             sort_order = EXCLUDED.sort_order,
             is_active = EXCLUDED.is_active,
             updated_at = now()
           RETURNING id, slug, name, placement, is_ranked AS "isRanked",
                     max_attempts AS "maxAttempts", sort_order AS "sortOrder",
                     is_active AS "isActive", created_at AS "createdAt", updated_at AS "updatedAt"`,
          [d.slug, d.name, d.placement, d.isRanked, d.maxAttempts, d.sortOrder, d.isActive],
        );
        const category = res.rows[0];
        await audit(client, (req as any).staffUser, 'exam_category.upserted', 'exam_category', category.id, {
          slug: d.slug,
          placement: d.placement,
          isRanked: d.isRanked,
          maxAttempts: d.maxAttempts,
          isActive: d.isActive,
        });
        await client.query('COMMIT');
        await invalidateExamCaches(redis, req.log);
        return { success: true, category };
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        return sendInternalError(reply, err);
      } finally {
        client.release();
      }
    },
  );

  // =========================================================================
  // 2. RECURRING EXAM SCHEDULE RULES
  // =========================================================================
  app.get(
    '/api/v1/management/exam-schedules',
    { preHandler: [requireStaffRole(['scheduler', 'super_admin'])] },
    async (_req, reply: FastifyReply) => {
      if (!db) return reply.status(503).send({ error: 'Database service unavailable' });
      try {
        const res = await db.query(`
          SELECT r.id, r.name, r.category_slug AS "categorySlug",
                 r.target_university_id AS "targetUniversityId",
                 u.code AS "universityCode", u.short_name AS "universityName",
                 r.track, r.title_template AS "titleTemplate",
                 r.recurrence, r.days_of_week AS "daysOfWeek",
                 to_char(r.window_start, 'HH24:MI') AS "windowStart",
                 to_char(r.window_end, 'HH24:MI') AS "windowEnd",
                 r.timezone, r.duration_minutes AS "durationMinutes",
                 r.total_marks AS "totalMarks", r.negative_mark AS "negativeMark",
                 r.question_count AS "questionCount", r.section_quotas AS "sectionQuotas",
                 r.generate_days_ahead AS "generateDaysAhead", r.is_active AS "isActive",
                 r.created_by_email AS "createdByEmail",
                 r.created_at AS "createdAt", r.updated_at AS "updatedAt"
          FROM public.exam_schedule_rules r
          LEFT JOIN public.universities u ON u.id = r.target_university_id
          ORDER BY r.is_active DESC, r.created_at DESC
        `);
        return { success: true, count: res.rows.length, schedules: res.rows };
      } catch (err) {
        return sendInternalError(reply, err);
      }
    },
  );

  app.post(
    '/api/v1/management/exam-schedules',
    { preHandler: [requireStaffRole(['scheduler', 'super_admin'])] },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const parse = ExamScheduleRuleSchema.safeParse(req.body);
      if (!parse.success) return reply.status(400).send({ error: parse.error.errors[0].message });
      if (!db) return reply.status(503).send({ error: 'Database service unavailable' });

      const d = parse.data;
      const actor = (req as any).staffUser;
      const client = await db.connect();
      try {
        await client.query('BEGIN');

        if (d.isActive) {
          const overlap = await client.query(
            `SELECT id, name FROM public.exam_schedule_rules
             WHERE is_active = true
               AND category_slug = $1
               AND target_university_id IS NOT DISTINCT FROM $2::uuid
               AND window_start < $3::time
               AND window_end > $4::time
               AND (
                 $5::text = 'daily'
                 OR recurrence = 'daily'
                 OR (days_of_week && COALESCE($6::smallint[], '{}'::smallint[]))
               )
             LIMIT 1`,
            [
              d.categorySlug,
              d.targetUniversityId ?? null,
              d.windowEnd,
              d.windowStart,
              d.recurrence,
              d.daysOfWeek ?? null,
            ],
          );
          if (overlap.rowCount && overlap.rowCount > 0) {
            await client.query('ROLLBACK');
            return reply.status(409).send({
              error: `Overlaps with existing active rule "${overlap.rows[0].name}" (${overlap.rows[0].id}).`,
            });
          }
        }

        const ins = await client.query(
          `INSERT INTO public.exam_schedule_rules (
             name, category_slug, target_university_id, track, title_template,
             recurrence, days_of_week, window_start, window_end, timezone,
             duration_minutes, total_marks, negative_mark, question_count,
             section_quotas, generate_days_ahead, is_active, created_by_email
           ) VALUES ($1,$2,$3::uuid,$4,$5,$6,$7::smallint[],$8::time,$9::time,$10,$11,$12,$13,$14,$15::jsonb,$16,$17,$18)
           RETURNING id, name, category_slug AS "categorySlug", target_university_id AS "targetUniversityId",
                     track, title_template AS "titleTemplate", recurrence, days_of_week AS "daysOfWeek",
                     to_char(window_start, 'HH24:MI') AS "windowStart",
                     to_char(window_end, 'HH24:MI') AS "windowEnd",
                     timezone, duration_minutes AS "durationMinutes",
                     total_marks AS "totalMarks", negative_mark AS "negativeMark",
                     question_count AS "questionCount", section_quotas AS "sectionQuotas",
                     generate_days_ahead AS "generateDaysAhead", is_active AS "isActive",
                     created_by_email AS "createdByEmail", created_at AS "createdAt"`,
          [
            d.name,
            d.categorySlug,
            d.targetUniversityId ?? null,
            d.track,
            d.titleTemplate,
            d.recurrence,
            d.recurrence === 'weekly' ? (d.daysOfWeek ?? null) : null,
            d.windowStart,
            d.windowEnd,
            d.timezone,
            d.durationMinutes,
            d.totalMarks,
            d.negativeMark,
            d.questionCount,
            d.sectionQuotas ? JSON.stringify(d.sectionQuotas) : null,
            d.generateDaysAhead,
            d.isActive,
            actor.email,
          ],
        );

        const rule = ins.rows[0];
        await audit(client, actor, 'exam_schedule.created', 'exam_schedule_rule', rule.id, {
          name: d.name,
          categorySlug: d.categorySlug,
          recurrence: d.recurrence,
          windowStart: d.windowStart,
          windowEnd: d.windowEnd,
        });
        await client.query('COMMIT');
        return reply.status(201).send({ success: true, schedule: rule });
      } catch (err: any) {
        await client.query('ROLLBACK').catch(() => undefined);
        if (err?.code === '23503') {
          return reply.status(400).send({ error: 'Unknown categorySlug or targetUniversityId.' });
        }
        return sendInternalError(reply, err);
      } finally {
        client.release();
      }
    },
  );

  app.put<{ Params: { id: string } }>(
    '/api/v1/management/exam-schedules/:id',
    { preHandler: [requireStaffRole(['scheduler', 'super_admin'])] },
    async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const partial = UpdateExamScheduleRuleSchema.safeParse(req.body);
      if (!partial.success) return reply.status(400).send({ error: partial.error.errors[0].message });
      if (!db) return reply.status(503).send({ error: 'Database service unavailable' });

      const actor = (req as any).staffUser;
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const found = await client.query(
          `SELECT * FROM public.exam_schedule_rules WHERE id = $1::uuid FOR UPDATE`,
          [req.params.id],
        );
        if (!found.rowCount) {
          await client.query('ROLLBACK');
          return reply.status(404).send({ error: 'Schedule rule not found.' });
        }
        const cur = found.rows[0];
        const p = partial.data;

        const mergedCandidate = {
          name: p.name ?? cur.name,
          categorySlug: p.categorySlug ?? cur.category_slug,
          targetUniversityId: p.targetUniversityId !== undefined ? p.targetUniversityId : cur.target_university_id,
          track: p.track ?? cur.track,
          titleTemplate: p.titleTemplate ?? cur.title_template,
          recurrence: p.recurrence ?? cur.recurrence,
          daysOfWeek: p.daysOfWeek !== undefined ? p.daysOfWeek : cur.days_of_week,
          windowStart: p.windowStart ?? normalizeTimeToHHMM(cur.window_start),
          windowEnd: p.windowEnd ?? normalizeTimeToHHMM(cur.window_end),
          timezone: p.timezone ?? cur.timezone,
          durationMinutes: p.durationMinutes ?? Number(cur.duration_minutes),
          totalMarks: p.totalMarks ?? Number(cur.total_marks),
          negativeMark: p.negativeMark ?? Number(cur.negative_mark),
          questionCount: p.questionCount ?? Number(cur.question_count),
          sectionQuotas: p.sectionQuotas !== undefined ? p.sectionQuotas : cur.section_quotas,
          generateDaysAhead: p.generateDaysAhead ?? Number(cur.generate_days_ahead),
          isActive: p.isActive !== undefined ? p.isActive : Boolean(cur.is_active),
        };

        const validated = ExamScheduleRuleSchema.safeParse(mergedCandidate);
        if (!validated.success) {
          await client.query('ROLLBACK');
          return reply.status(400).send({ error: validated.error.errors[0].message });
        }
        const d = validated.data;

        if (d.isActive) {
          const overlap = await client.query(
            `SELECT id, name FROM public.exam_schedule_rules
             WHERE id <> $7::uuid
               AND is_active = true
               AND category_slug = $1
               AND target_university_id IS NOT DISTINCT FROM $2::uuid
               AND window_start < $3::time
               AND window_end > $4::time
               AND (
                 $5::text = 'daily'
                 OR recurrence = 'daily'
                 OR (days_of_week && COALESCE($6::smallint[], '{}'::smallint[]))
               )
             LIMIT 1`,
            [
              d.categorySlug,
              d.targetUniversityId ?? null,
              d.windowEnd,
              d.windowStart,
              d.recurrence,
              d.daysOfWeek ?? null,
              req.params.id,
            ],
          );
          if (overlap.rowCount && overlap.rowCount > 0) {
            await client.query('ROLLBACK');
            return reply.status(409).send({
              error: `Overlaps with existing active rule "${overlap.rows[0].name}" (${overlap.rows[0].id}).`,
            });
          }
        }

        const upd = await client.query(
          `UPDATE public.exam_schedule_rules
           SET name = $2, category_slug = $3, target_university_id = $4::uuid, track = $5,
               title_template = $6, recurrence = $7, days_of_week = $8::smallint[],
               window_start = $9::time, window_end = $10::time, timezone = $11,
               duration_minutes = $12, total_marks = $13, negative_mark = $14,
               question_count = $15, section_quotas = $16::jsonb, generate_days_ahead = $17,
               is_active = $18, updated_at = now()
           WHERE id = $1::uuid
           RETURNING id, name, category_slug AS "categorySlug", target_university_id AS "targetUniversityId",
                     track, title_template AS "titleTemplate", recurrence, days_of_week AS "daysOfWeek",
                     to_char(window_start, 'HH24:MI') AS "windowStart",
                     to_char(window_end, 'HH24:MI') AS "windowEnd",
                     timezone, duration_minutes AS "durationMinutes",
                     total_marks AS "totalMarks", negative_mark AS "negativeMark",
                     question_count AS "questionCount", section_quotas AS "sectionQuotas",
                     generate_days_ahead AS "generateDaysAhead", is_active AS "isActive",
                     updated_at AS "updatedAt"`,
          [
            req.params.id,
            d.name,
            d.categorySlug,
            d.targetUniversityId ?? null,
            d.track,
            d.titleTemplate,
            d.recurrence,
            d.recurrence === 'weekly' ? (d.daysOfWeek ?? null) : null,
            d.windowStart,
            d.windowEnd,
            d.timezone,
            d.durationMinutes,
            d.totalMarks,
            d.negativeMark,
            d.questionCount,
            d.sectionQuotas ? JSON.stringify(d.sectionQuotas) : null,
            d.generateDaysAhead,
            d.isActive,
          ],
        );

        await audit(client, actor, 'exam_schedule.updated', 'exam_schedule_rule', req.params.id, {
          name: d.name,
          isActive: d.isActive,
        });
        await client.query('COMMIT');
        return { success: true, schedule: upd.rows[0] };
      } catch (err: any) {
        await client.query('ROLLBACK').catch(() => undefined);
        if (err?.code === '22P02') return reply.status(400).send({ error: 'Invalid schedule rule identifier.' });
        if (err?.code === '23503') return reply.status(400).send({ error: 'Unknown categorySlug or targetUniversityId.' });
        return sendInternalError(reply, err);
      } finally {
        client.release();
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/v1/management/exam-schedules/:id/pause',
    { preHandler: [requireStaffRole(['scheduler', 'super_admin'])] },
    async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      if (!db) return reply.status(503).send({ error: 'Database service unavailable' });
      const actor = (req as any).staffUser;
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const upd = await client.query(
          `UPDATE public.exam_schedule_rules
           SET is_active = false, updated_at = now()
           WHERE id = $1::uuid
           RETURNING id, name, is_active AS "isActive"`,
          [req.params.id],
        );
        if (!upd.rowCount) {
          await client.query('ROLLBACK');
          return reply.status(404).send({ error: 'Schedule rule not found.' });
        }
        await audit(client, actor, 'exam_schedule.paused', 'exam_schedule_rule', req.params.id, {
          name: upd.rows[0].name,
        });
        await client.query('COMMIT');
        return { success: true, schedule: upd.rows[0] };
      } catch (err: any) {
        await client.query('ROLLBACK').catch(() => undefined);
        if (err?.code === '22P02') return reply.status(400).send({ error: 'Invalid schedule rule identifier.' });
        return sendInternalError(reply, err);
      } finally {
        client.release();
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/v1/management/exam-schedules/:id/generate',
    { preHandler: [requireStaffRole(['scheduler', 'super_admin'])] },
    async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      if (!db) return reply.status(503).send({ error: 'Database service unavailable' });
      const actor = (req as any).staffUser;
      try {
        const result = await generateForRule(db, req.params.id, actor, redis);
        if (!result.found) {
          return reply.status(404).send({ error: 'Schedule rule not found.' });
        }
        return {
          success: true,
          ruleId: req.params.id,
          created: result.created,
          skipped: result.skipped,
        };
      } catch (err: any) {
        if (err?.code === '22P02') return reply.status(400).send({ error: 'Invalid schedule rule identifier.' });
        return sendInternalError(reply, err);
      }
    },
  );

  // =========================================================================
  // 3. MANAGEMENT EXAM CALENDAR
  // =========================================================================
  app.get<{ Querystring: { from?: string; to?: string; university?: string } }>(
    '/api/v1/management/exam-calendar',
    { preHandler: [requireStaffRole(['scheduler', 'super_admin'])] },
    async (req: FastifyRequest<{ Querystring: { from?: string; to?: string; university?: string } }>, reply: FastifyReply) => {
      if (!db) return reply.status(503).send({ error: 'Database service unavailable' });

      const todayStr = new Date().toISOString().slice(0, 10);
      const twoWeeksStr = new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10);
      const from = (req.query.from || todayStr).trim();
      const to = (req.query.to || twoWeeksStr).trim();
      const uni = (req.query.university || '').trim();

      if (!DATE_RE.test(from) || !DATE_RE.test(to)) {
        return reply.status(400).send({ error: 'from and to must be formatted as YYYY-MM-DD.' });
      }
      const fromDate = new Date(`${from}T00:00:00Z`);
      const toDate = new Date(`${to}T00:00:00Z`);
      if (Number.isNaN(fromDate.getTime()) || Number.isNaN(toDate.getTime())) {
        return reply.status(400).send({ error: 'Invalid calendar date.' });
      }
      const diffDays = (toDate.getTime() - fromDate.getTime()) / 86400000;
      if (diffDays < 0 || diffDays > 62) {
        return reply.status(400).send({ error: 'Calendar range must be between 0 and 62 days.' });
      }

      try {
        const params: unknown[] = [from, to];
        let uniClause = '';
        if (uni && uni.toUpperCase() !== 'ALL') {
          params.push(uni.toLowerCase());
          uniClause = 'AND (LOWER(u.code) = $3 OR LOWER(u.slug) = $3)';
        }

        const res = await db.query(
          `SELECT e.id, e.title, e.exam_type AS "examType",
                  e.starts_at AS "startsAt", e.ends_at AS "endsAt",
                  e.schedule_rule_id AS "scheduleRuleId",
                  u.code AS "universityCode",
                  CASE
                    WHEN COALESCE(e.is_draft, false) = true THEN 'draft'
                    WHEN NOT COALESCE(e.is_active, false) THEN 'cancelled'
                    WHEN e.ends_at IS NOT NULL AND e.ends_at <= now() THEN 'completed'
                    WHEN e.starts_at IS NOT NULL AND e.starts_at > now() THEN 'scheduled'
                    ELSE 'live'
                  END AS status
           FROM public.exams e
           LEFT JOIN public.universities u ON u.id = e.target_university_id
           WHERE (
             (e.starts_at IS NOT NULL AND e.starts_at < ($2::date + interval '1 day') AND (e.ends_at IS NULL OR e.ends_at >= $1::date))
             OR (e.starts_at IS NULL AND e.ends_at IS NOT NULL AND e.ends_at >= $1::date AND e.ends_at < ($2::date + interval '1 day'))
             OR (e.starts_at IS NULL AND e.ends_at IS NULL AND e.created_at >= $1::date AND e.created_at < ($2::date + interval '1 day'))
           )
           ${uniClause}
           ORDER BY COALESCE(e.starts_at, e.created_at) ASC`,
          params,
        );

        return {
          success: true,
          from,
          to,
          count: res.rows.length,
          exams: res.rows,
        };
      } catch (err) {
        return sendInternalError(reply, err);
      }
    },
  );
};
