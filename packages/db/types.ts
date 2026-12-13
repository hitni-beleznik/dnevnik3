import type { ColumnType, Generated } from 'kysely';

type Day = ColumnType<Date, string, string>;
type Bytes = Buffer;
type RegisterKey = { id: Generated<string>; school_id: string; school_year_id: string };

export interface Database {
  schools: { id: Generated<string>; name: string };
  classes: RegisterKey & { grade_level: number; label: string; class_teacher_id: string | null };
  students: { id: Generated<string>; school_id: string; first_name: string; last_name: string };
  enrollments: { id: Generated<string>; school_id: string; class_id: string; student_id: string;
    roll_no: number | null; enrolled_on: Day; left_on: Day | null; status: 'active' | 'left' | 'completed' };
  teaching_assignments: { id: Generated<string>; school_id: string; class_id: string; subject_id: string;
    teacher_id: string; group_id: string | null };
  lessons: RegisterKey & { assignment_id: string; class_id: string; teacher_id: string;
    group_id: string | null; lesson_date: Day; period_no: number; is_block: boolean; topic: string };
  absences: RegisterKey & { lesson_id: string; student_id: string;
    status: Generated<'unresolved' | 'justified' | 'unjustified'> };
  grades: RegisterKey & { student_id: string; class_id: string; subject_id: string; teacher_id: string;
    value: number | null; descriptive: string | null; kind: 'oral' | 'written' | 'test' | 'homework' | 'activity' | 'other';
    graded_on: Day; note: string | null };
  devices: { id: Generated<string>; user_id: string; public_key: Bytes; label: string | null; revoked_at: Date | null };
  sync_envelopes: { op_id: string; school_year_id: string; school_id: string; device_id: string;
    client_seq: string; client_time: Date; signature: Bytes; payload: unknown;
    status: 'received' | 'applied' | 'conflict' | 'rejected'; conflict_reason: string | null };
}
