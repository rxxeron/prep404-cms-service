import assert from 'assert';
import { renderTitleTemplate } from '../src/services/exam_scheduler.service';
import { ExamScheduleRuleSchema } from '../src/routes/exam_schedule.routes';

console.log('Running exam_scheduler.test.ts...');

// 1. renderTitleTemplate replaces all occurrences of {date} and {university}
assert.strictEqual(
  renderTitleTemplate('{university} Daily Live ({date}) - {university} [{date}]', {
    date: '2026-11-23',
    university: 'BRACU',
  }),
  'BRACU Daily Live (2026-11-23) - BRACU [2026-11-23]',
  'All {date} and {university} placeholders must be replaced',
);

const validDailyRule = {
  name: 'BRACU Daily Morning',
  categorySlug: 'daily_live',
  track: 'private_uni',
  titleTemplate: '{university} Daily Mock — {date}',
  recurrence: 'daily' as const,
  windowStart: '10:00',
  windowEnd: '22:00',
  timezone: 'Asia/Dhaka',
  durationMinutes: 30,
  totalMarks: 50,
  negativeMark: 0.25,
  questionCount: 20,
  generateDaysAhead: 7,
  isActive: true,
};

// 2. Valid daily rule passes
assert.strictEqual(ExamScheduleRuleSchema.safeParse(validDailyRule).success, true);

// 3. Rejects windowEnd <= windowStart (equal and earlier)
assert.strictEqual(
  ExamScheduleRuleSchema.safeParse({ ...validDailyRule, windowStart: '10:00', windowEnd: '10:00' }).success,
  false,
  'Must reject windowEnd equal to windowStart',
);
assert.strictEqual(
  ExamScheduleRuleSchema.safeParse({ ...validDailyRule, windowStart: '18:00', windowEnd: '12:00' }).success,
  false,
  'Must reject windowEnd earlier than windowStart',
);

// 4. Rejects weekly recurrence without daysOfWeek or empty daysOfWeek
assert.strictEqual(
  ExamScheduleRuleSchema.safeParse({ ...validDailyRule, recurrence: 'weekly' }).success,
  false,
  'Must reject weekly rule missing daysOfWeek',
);
assert.strictEqual(
  ExamScheduleRuleSchema.safeParse({ ...validDailyRule, recurrence: 'weekly', daysOfWeek: [] }).success,
  false,
  'Must reject weekly rule with empty daysOfWeek',
);
assert.strictEqual(
  ExamScheduleRuleSchema.safeParse({ ...validDailyRule, recurrence: 'weekly', daysOfWeek: [5, 6] }).success,
  true,
  'Weekly rule with valid daysOfWeek must pass',
);

// 5. Rejects sectionQuotas whose counts do not sum to questionCount
assert.strictEqual(
  ExamScheduleRuleSchema.safeParse({
    ...validDailyRule,
    questionCount: 20,
    sectionQuotas: [
      { subjectSlug: 'english', count: 10 },
      { subjectSlug: 'math', count: 5 },
    ],
  }).success,
  false,
  'Must reject sectionQuotas sum (15) != questionCount (20)',
);
assert.strictEqual(
  ExamScheduleRuleSchema.safeParse({
    ...validDailyRule,
    questionCount: 20,
    sectionQuotas: [
      { subjectSlug: 'english', count: 10 },
      { subjectSlug: 'math', count: 10 },
    ],
  }).success,
  true,
  'Matching sectionQuotas sum must pass',
);

console.log('✓ PASS: exam_scheduler.test.ts');
