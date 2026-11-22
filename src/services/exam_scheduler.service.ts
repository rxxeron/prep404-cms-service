import crypto from 'crypto';
import { Pool } from 'pg';
import { RedisService } from '../redis/redis.service';
import { invalidateExamCaches } from './exam_cache.service';

export interface SectionQuota {
  subjectSlug: string;
  count: number;
  name?: string;
}

export interface ScheduleRuleRow {
  id: string;
  name: string;
  category_slug: string;
  target_university_id: string | null;
  university_code: string;
  track: string;
  title_template: string;
  recurrence: 'daily' | 'weekly';
  days_of_week: number[] | null;
  window_start: string;
  window_end: string;
  timezone: string;
  duration_minutes: number;
  total_marks: number;
  negative_mark: number;
  question_count: number;
  section_quotas: SectionQuota[] | null;
  generate_days_ahead: number;
  is_active: boolean;
}

export interface ComputedOccurrence {
  occurrence_date: string;
  starts_at: Date;
  ends_at: Date;
}

export interface GenerateRuleResult {
  found: boolean;
  created: string[];
  skipped: Array<{ date: string; reason: 'exists' | 'overlap' | 'insufficient_questions' }>;
}

const SLUG_ALIASES: Record<string, string> = {
  eng: 'english',
  english: 'english',
  'english-language': 'english',
  quant: 'general_mathematics',
  math: 'general_mathematics',
  'general-mathematics': 'general_mathematics',
  gen_math: 'general_mathematics',
  'higher-math': 'higher_mathematics',
  high_math: 'higher_mathematics',
  higher_mathematics: 'higher_mathematics',
  physics: 'physics',
  phy: 'physics',
  chemistry: 'chemistry',
  chem: 'chemistry',
  biology: 'biology',
  bio: 'biology',
};

const deployableQuestionPredicate = (alias: string) =>
  `${alias}.is_active = true AND ${alias}.review_status = 'approved' AND ${alias}.topic_id IS NOT NULL AND length(trim(COALESCE(${alias}.stem_primary,''))) >= 5 AND length(trim(COALESCE(${alias}.solution_markdown,''))) >= 3 AND CASE WHEN jsonb_typeof(${alias}.options)='array' THEN jsonb_array_length(${alias}.options) >= 2 AND (SELECT count(*) FROM jsonb_array_elements(${alias}.options) AS option_item WHERE COALESCE(option_item->>'is_correct','false')='true') = 1 ELSE false END`;

export function renderTitleTemplate(
  tpl: string,
  vars: { date: string; university: string },
): string {
  return tpl
    .replaceAll('{date}', vars.date)
    .replaceAll('{university}', vars.university);
}

export async function computeOccurrences(db: Pool, ruleId: string): Promise<ComputedOccurrence[]> {
  const res = await db.query<ComputedOccurrence>(
    `SELECT d::date::text AS occurrence_date,
            (d::date + r.window_start) AT TIME ZONE r.timezone AS starts_at,
            (d::date + r.window_end)   AT TIME ZONE r.timezone AS ends_at
     FROM public.exam_schedule_rules r,
       generate_series(
         (now() AT TIME ZONE r.timezone)::date,
         (now() AT TIME ZONE r.timezone)::date + (r.generate_days_ahead - 1),
         interval '1 day'
       ) d
     WHERE r.id = $1::uuid
       AND (r.recurrence = 'daily' OR EXTRACT(DOW FROM d)::int = ANY(r.days_of_week))
       AND ((d::date + r.window_end) AT TIME ZONE r.timezone) > now()
     ORDER BY d::date ASC`,
    [ruleId],
  );
  return res.rows;
}

export async function generateForRule(
  db: Pool,
  ruleId: string,
  actor: { email: string; role: string } = { email: 'scheduler-job@prep404.system', role: 'super_admin' },
  redis?: RedisService,
): Promise<GenerateRuleResult> {
  const ruleRes = await db.query<ScheduleRuleRow>(
    `SELECT r.*, COALESCE(u.code, 'ALL') AS university_code
     FROM public.exam_schedule_rules r
     LEFT JOIN public.universities u ON u.id = r.target_university_id
     WHERE r.id = $1::uuid
     LIMIT 1`,
    [ruleId],
  );

  if (ruleRes.rows.length === 0) {
    return { found: false, created: [], skipped: [] };
  }

  const rule = ruleRes.rows[0];
  const occurrences = await computeOccurrences(db, ruleId);
  const created: string[] = [];
  const skipped: GenerateRuleResult['skipped'] = [];

  for (const occ of occurrences) {
    const client = await db.connect();
    try {
      await client.query('BEGIN');

      const existing = await client.query(
        `SELECT 1 FROM public.exams
         WHERE schedule_rule_id = $1::uuid AND occurrence_date = $2::date
         LIMIT 1`,
        [rule.id, occ.occurrence_date],
      );
      if (existing.rowCount && existing.rowCount > 0) {
        await client.query('ROLLBACK');
        skipped.push({ date: occ.occurrence_date, reason: 'exists' });
        continue;
      }

      const overlap = await client.query(
        `SELECT 1 FROM public.exams
         WHERE is_active = true
           AND COALESCE(is_draft, false) = false
           AND exam_type = $1
           AND target_university_id IS NOT DISTINCT FROM $2::uuid
           AND starts_at < $4::timestamptz
           AND ends_at > $3::timestamptz
         LIMIT 1`,
        [rule.category_slug, rule.target_university_id, occ.starts_at, occ.ends_at],
      );
      if (overlap.rowCount && overlap.rowCount > 0) {
        await client.query('ROLLBACK');
        skipped.push({ date: occ.occurrence_date, reason: 'overlap' });
        continue;
      }

      const selectedQuestionIds: string[] = [];
      const selectedSet = new Set<string>();
      const quotas = Array.isArray(rule.section_quotas) ? rule.section_quotas : null;
      let insufficient = false;

      if (quotas && quotas.length > 0) {
        for (const quota of quotas) {
          const targetSlug = SLUG_ALIASES[quota.subjectSlug.toLowerCase()] || quota.subjectSlug.toLowerCase();
          const seed1 = crypto.randomUUID();
          const qRes = await client.query<{ id: string }>(
            `SELECT q.id
             FROM public.questions q
             JOIN public.academic_subjects s ON s.id = q.subject_id
             WHERE ${deployableQuestionPredicate('q')}
               AND (s.slug = $1 OR s.slug ILIKE $2)
               AND NOT (q.id = ANY($4::uuid[]))
             ORDER BY (q.id >= $5::uuid) DESC, q.id ASC
             LIMIT $3`,
            [targetSlug, `%${targetSlug}%`, quota.count, [...selectedSet], seed1],
          );

          let picked = qRes.rows;
          if (picked.length < quota.count) {
            const needed = quota.count - picked.length;
            const excludedIds = [...selectedSet, ...picked.map((x) => x.id)];
            const seed2 = crypto.randomUUID();
            const fallbackRes = await client.query<{ id: string }>(
              `SELECT q.id
               FROM public.questions q
               LEFT JOIN public.academic_subjects s ON s.id = q.subject_id
               WHERE ${deployableQuestionPredicate('q')}
                 AND NOT (q.id = ANY($2::uuid[]))
               ORDER BY (q.id >= $3::uuid) DESC, q.id ASC
               LIMIT $1`,
              [needed, excludedIds, seed2],
            );
            picked = [...picked, ...fallbackRes.rows];
          }

          if (picked.length < quota.count) {
            insufficient = true;
            break;
          }

          for (const row of picked) {
            selectedQuestionIds.push(row.id);
            selectedSet.add(row.id);
          }
        }
      } else {
        const seed = crypto.randomUUID();
        const qRes = await client.query<{ id: string }>(
          `SELECT q.id
           FROM public.questions q
           WHERE ${deployableQuestionPredicate('q')}
             AND q.item_type = 'mcq_standalone'
             AND jsonb_array_length(q.options) >= 2
           ORDER BY (q.id >= $2::uuid) DESC, q.id ASC
           LIMIT $1`,
          [rule.question_count, seed],
        );

        if (qRes.rows.length < rule.question_count) {
          insufficient = true;
        } else {
          for (const row of qRes.rows) {
            selectedQuestionIds.push(row.id);
          }
        }
      }

      if (insufficient) {
        await client.query('ROLLBACK');
        skipped.push({ date: occ.occurrence_date, reason: 'insufficient_questions' });
        continue;
      }

      const title = renderTitleTemplate(rule.title_template, {
        date: occ.occurrence_date,
        university: rule.university_code,
      });

      const examIns = await client.query<{ id: string }>(
        `INSERT INTO public.exams (
           title, track, exam_type, duration_seconds, total_marks,
           negative_mark_per_question, starts_at, ends_at, is_active, is_draft,
           target_university_id, draft_question_count, schedule_rule_id, occurrence_date
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true, false, $9, $10, $11, $12::date)
         RETURNING id`,
        [
          title,
          rule.track,
          rule.category_slug,
          rule.duration_minutes * 60,
          rule.total_marks,
          rule.negative_mark,
          occ.starts_at,
          occ.ends_at,
          rule.target_university_id,
          selectedQuestionIds.length,
          rule.id,
          occ.occurrence_date,
        ],
      );

      const examId = examIns.rows[0].id;
      await client.query(
        `INSERT INTO public.exam_questions (exam_id, question_id, question_order)
         SELECT $1::uuid, selected.id, selected.position::integer
         FROM UNNEST($2::uuid[]) WITH ORDINALITY AS selected(id, position)
         ON CONFLICT DO NOTHING`,
        [examId, selectedQuestionIds],
      );

      await client.query(
        `INSERT INTO public.staff_audit_logs
           (actor_email, actor_role, action, entity_type, entity_id, metadata)
         VALUES ($1, $2, 'exam.schedule_generated', 'exam', $3, $4::jsonb)`,
        [
          actor.email,
          actor.role,
          examId,
          JSON.stringify({
            ruleId: rule.id,
            occurrenceDate: occ.occurrence_date,
            title,
            questionCount: selectedQuestionIds.length,
          }),
        ],
      );

      await client.query('COMMIT');
      created.push(examId);
    } catch (err: any) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (err?.code === '23505') {
        skipped.push({ date: occ.occurrence_date, reason: 'exists' });
        continue;
      }
      throw err;
    } finally {
      client.release();
    }
  }

  if (created.length > 0 && redis) {
    await invalidateExamCaches(
      redis,
      { warn: (o, m) => console.warn(m || '[ExamScheduler]', o) },
      created,
    );
  }

  return { found: true, created, skipped };
}

export async function runSchedulerPass(db: Pool, redis: RedisService): Promise<void> {
  const lockKey = 'exam_scheduler:run';
  let acquired = false;
  try {
    acquired = await redis.acquireLock(lockKey, 600);
    if (!acquired) return;

    const rulesRes = await db.query<{ id: string }>(
      `SELECT id FROM public.exam_schedule_rules WHERE is_active = true ORDER BY created_at ASC`,
    );

    const systemActor = { email: 'scheduler-job@prep404.system', role: 'super_admin' };
    for (const rule of rulesRes.rows) {
      try {
        await generateForRule(db, rule.id, systemActor, redis);
      } catch (err) {
        console.error(`[ExamScheduler] Rule ${rule.id} generation error:`, err);
      }
    }
  } catch (err) {
    console.error('[ExamScheduler] Pass failed:', err);
  } finally {
    if (acquired) {
      await redis.releaseLock(lockKey).catch(() => undefined);
    }
  }
}

export function startExamSchedulerJob(db: Pool, redis: RedisService): NodeJS.Timeout | null {
  if (process.env.EXAM_SCHEDULER_ENABLED === 'false') {
    console.log('[ExamScheduler] Disabled via EXAM_SCHEDULER_ENABLED=false');
    return null;
  }

  const parsedInterval = Number.parseInt(process.env.EXAM_SCHEDULER_INTERVAL_MS || '900000', 10);
  const intervalMs = Number.isFinite(parsedInterval) && parsedInterval >= 1000 ? parsedInterval : 900000;

  void runSchedulerPass(db, redis);
  const timer = setInterval(() => {
    void runSchedulerPass(db, redis);
  }, intervalMs);
  timer.unref();
  return timer;
}
