import { z } from 'zod';

export const uuid = z.uuid();
export const date = z.iso.date();
const text = schema => z.string().transform(value => value.toWellFormed().replace(/[\p{Cc}]/gu,'')).pipe(schema);
export const jsonbText = z.string().refine(value => !value.includes('\0') && value.isWellFormed());
const mark = z.number().int().min(1).max(5);
const term = z.number().int().min(1).max(2);
const detail = text(z.string().trim().min(1).max(2000));
const assignment = uuid;
const testKind = z.enum(['written_assignment','test','quiz']);
const testFields = { date,kind:testKind,note:detail };
const assessment = z.union([
  z.strictObject({ proposal_id:uuid,value:z.number().int().min(1).max(5) }),
  z.strictObject({ proposal_id:uuid,descriptive:text(z.string().trim().min(1).max(2000)) }),
]);

export const payload = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('lesson'), assignment: uuid, date,
    period: z.number().int().min(0).max(12), block: z.boolean(), shift:z.enum(['morning','afternoon']).optional(),
    topic: text(z.string().trim().min(1).max(300)),
    monitors:z.array(uuid).max(2).refine(ids=>new Set(ids).size===ids.length).optional(),
    absences: z.array(uuid).max(100).refine(ids => new Set(ids).size === ids.length),
  }),
  z.strictObject({
    type: z.literal('grade'), assignment: uuid, student: uuid, date,
    kind: z.enum(['oral', 'written', 'test', 'homework', 'activity', 'other']),
    value: mark, corrects:uuid.optional(), note: text(z.string().max(300)).optional(),
  }),
  z.strictObject({ type:z.literal('lesson_update'),assignment,lesson:uuid,topic:text(z.string().trim().min(1).max(300)) }),
  z.strictObject({ type:z.literal('lesson_delete'),assignment,lesson:uuid }),
  z.strictObject({ type:z.literal('grade_delete'),assignment,grade:uuid,reason:detail }),
  z.strictObject({ type:z.literal('bulk_grades'),assignment,test:uuid,
    entries:z.array(z.strictObject({ student:uuid,value:mark })).min(1).max(100)
      .refine(rows => new Set(rows.map(row => row.student)).size === rows.length) }),
  z.strictObject({ type:z.literal('test_create'),assignment,...testFields }),
  z.strictObject({ type:z.literal('test_update'),assignment,test:uuid,...testFields }),
  z.strictObject({ type:z.literal('test_delete'),assignment,test:uuid }),
  z.strictObject({ type:z.literal('activity'),assignment,student:uuid,date,
    kind:z.enum(['praise','remark','note']),note:detail }),
  z.strictObject({ type:z.literal('homework'),assignment,date,due:date.optional(),note:detail }),
  z.strictObject({ type:z.literal('homework_update'),assignment,homework:uuid,date,due:date.optional(),note:detail }),
  z.strictObject({ type:z.literal('homework_delete'),assignment,homework:uuid }),
  z.strictObject({ type:z.literal('descriptive'),assignment,student:uuid,date,term,
    draft:uuid.optional(),state:z.enum(['draft','final']),note:detail,
    outcomes:z.array(z.enum(['understands','applies','explains','works_independently'])).max(4) }),
  z.strictObject({ type:z.literal('proposal'),assignment,student:uuid,term,
    value:mark.optional(),descriptive:detail.optional() }).refine(op => (op.value == null) !== (op.descriptive == null)),
  z.strictObject({ type:z.literal('proposal_update'),assignment,student:uuid,term,
    value:mark.optional(),descriptive:detail.optional() }).refine(op => (op.value == null) !== (op.descriptive == null)),
  z.strictObject({ type:z.literal('absence_decision'),absence:uuid,request:uuid.optional(),
    decision:z.enum(['justified','unjustified']) }),
  z.strictObject({ type:z.literal('discipline_open'),classId:uuid,student:uuid,
    offence:z.enum(['minor','serious']),note:detail }),
  z.strictObject({ type:z.literal('discipline_hearing'),caseId:uuid,note:detail }),
  z.strictObject({ type:z.literal('discipline_decision'),caseId:uuid,note:detail,measure:detail,
    work:detail.optional(),hours:z.number().int().positive().max(100).optional(),
    minutes:z.number().int().min(15).max(6000).multipleOf(15).optional(),
  }).refine(op => Number(Boolean(op.work)) === Number(Boolean(op.hours)) + Number(Boolean(op.minutes))),
  z.strictObject({ type:z.literal('discipline_execution'),caseId:uuid,note:detail }),
  z.strictObject({ type:z.literal('council_open'),classId:uuid,term,date }),
  z.strictObject({ type:z.literal('council_reopen_request'),council:uuid,reason:detail }),
  z.strictObject({ type:z.literal('council_reopen_approve'),request:uuid }),
  z.strictObject({
    type:z.literal('council_close'),council:uuid,minutes:detail.optional(),finals:z.array(assessment).max(1000),
    unrated:z.array(z.strictObject({student_id:uuid,subject_id:uuid})).max(1000).optional(),
    behaviour:z.array(z.strictObject({ student_id:uuid,value:mark.optional(),descriptive:detail.optional(),
      note:text(z.string().max(300)).optional() }).refine(op => (op.value == null) !== (op.descriptive == null))).max(100),
  }),
  z.strictObject({
    type:z.literal('change_request'),record:uuid,recordType:z.enum(['grade','lesson','absence']),
    action:z.enum(['correct','delete']),reason:text(z.string().trim().min(1).max(500)),
  }),
  z.strictObject({
    type:z.literal('change_decision'),request:uuid,status:z.enum(['forwarded','approved','rejected']),
  }),
]);

export const envelope = z.strictObject({
  id: z.uuidv7(), device: uuid, school: uuid, year: uuid,
  seq: z.number().int().positive(), time: z.number().int().min(1).max(4102444800),
  payload: z.record(z.string(), z.unknown()), signature: z.base64url().length(86),
});
