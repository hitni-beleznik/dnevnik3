import { z } from 'zod';

export const uuid = z.uuid();
export const date = z.iso.date();
const text = schema => z.string().transform(value => value.toWellFormed().replace(/[\p{Cc}]/gu,'')).pipe(schema);
export const jsonbText = z.string().refine(value => !value.includes('\0') && value.isWellFormed());
const assessment = z.union([
  z.strictObject({ proposal_id:uuid,value:z.number().int().min(1).max(5) }),
  z.strictObject({ proposal_id:uuid,descriptive:text(z.string().trim().min(1).max(2000)) }),
]);

export const payload = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('lesson'), assignment: uuid, date,
    period: z.number().int().min(0).max(12), block: z.boolean(),
    topic: text(z.string().trim().min(1).max(300)),
    absences: z.array(uuid).max(100).refine(ids => new Set(ids).size === ids.length),
  }),
  z.strictObject({
    type: z.literal('grade'), assignment: uuid, student: uuid, date,
    kind: z.enum(['oral', 'written', 'test', 'homework', 'activity', 'other']),
    value: z.number().int().min(1).max(5), note: text(z.string().max(300)).optional(),
  }),
  z.strictObject({
    type:z.literal('council_close'),council:uuid,finals:z.array(assessment).max(1000),
    behaviour:z.array(z.strictObject({ student_id:uuid,value:z.number().int().min(1).max(5),
      note:text(z.string().max(300)).optional() })).max(100),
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
