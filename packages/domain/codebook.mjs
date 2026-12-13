import { z } from 'zod';

const code=z.string().regex(/^[A-Z0-9_-]{1,24}$/u);
const name=z.string().trim().min(1).max(120);
const named={code,name};
const level=z.enum(['primary','secondary','other']);
export const codebook=z.strictObject({
  subjects:z.array(z.strictObject({...named,numeric:z.boolean()})).min(1).max(200),
  profiles:z.array(z.strictObject({...named,level,duration:z.number().int().min(1).max(8)})).min(1).max(200),
  curricula:z.array(z.strictObject({subject:code,profile:code,grade:z.number().int().min(1).max(8),
    weeklyHours:z.number().positive().max(40),minimumGrades:z.number().int().min(1).max(20).optional()})).min(1).max(1000),
  gradeTypes:z.array(z.strictObject(named)).min(1).max(50),
  behaviourScales:z.array(z.strictObject({...named,values:z.array(name).min(1).max(20)})).min(1).max(50),
}).superRefine((entry,context)=>{
  const unique=(rows,key,path)=>{
    const keys=rows.map(key);
    if (new Set(keys).size!==keys.length) context.addIssue({code:'custom',path:[path],message:'duplicate'});
  };
  for (const key of ['subjects','profiles','gradeTypes','behaviourScales']) unique(entry[key],row=>row.code,key);
  unique(entry.subjects,row=>row.name,'subjects');
  unique(entry.curricula,row=>JSON.stringify([row.profile,row.grade,row.subject]),'curricula');
  const subjects=new Set(entry.subjects.map(row=>row.code));
  const profiles=new Map(entry.profiles.map(row=>[row.code,row.duration]));
  entry.curricula.forEach((row,index)=>{
    if (!subjects.has(row.subject) || row.grade>(profiles.get(row.profile)??0))
      context.addIssue({code:'custom',path:['curricula',index],message:'unknown_catalog_entry'});
  });
});
