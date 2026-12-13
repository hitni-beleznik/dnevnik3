import sharp from 'sharp';
import { z } from 'zod';
import { photoBodyLimit } from '../../packages/domain/headers.mjs';
import { uuid } from '../../packages/domain/write.mjs';
import { body,params } from './routes.mjs';
import { Failure } from './request.mjs';

const photo = z.strictObject({ student:uuid,image:z.base64().min(8).max(699056) });
const inputLimit = 512 * 1024;
const invalid = () => new Failure(400,'invalid_input');

export function photoRoutes(app,prefix,{security,plane}) {
  const path = plane==='staff'?'/students':'/children';
  app.get(prefix+path+'/:id/photo',params(['id'],z.strictObject({v:z.coerce.number().int().min(0).optional()})),(req,reply)=>security.run(req,async client=>{
    const {rows:[result]}=await client.query('select app.pupil_photo($1) as image',[req.params.id]);
    if (!result.image) throw new Failure(404,'record_unavailable');
    return reply.type('image/jpeg').send(result.image);
  }));
  if (plane==='parent') return;

  app.get(prefix+'/students/:id/details',params(['id']),req=>security.run(req,async client=>{
    const {rows:[result]}=await client.query('select * from app.pupil_card_details($1)',[req.params.id]);
    if (!result) throw new Failure(404,'record_unavailable');
    return result;
  }));

  app.post(prefix+'/students/photo',{...body(photo),bodyLimit:photoBodyLimit},req=>security.run(req,async client=>{
    const {student,image}=req.body;
    const {rows:[access]}=await client.query('select edit_photo from app.pupil_card_details($1)',[student]);
    if (!access?.edit_photo) throw new Failure(403,'permission_denied');
    const decoded=Buffer.from(image,'base64');
    if (decoded.length>inputLimit) throw invalid();
    let data;
    try {
      const file=sharp(decoded,{limitInputPixels:12000000,failOn:'error'});
      const meta=await file.metadata();
      if (!['jpeg','png','webp'].includes(meta.format) || (meta.pages ?? 1)>1) throw invalid();
      data=await file.autoOrient().resize(512,512,{fit:'inside',withoutEnlargement:true})
        .flatten({background:'white'}).jpeg({quality:79}).toBuffer();
    } catch { throw invalid(); }
    await client.query('select app.save_pupil_photo($1,$2)',[student,data]);
    return {saved:true};
  },{write:true}));

  app.post(prefix+'/students/photo/remove',body(z.strictObject({student:uuid})),
    req=>security.run(req,async client=>{
      await client.query('select app.save_pupil_photo($1,null)',[req.body.student]);
      return {saved:true};
    },{write:true}));

  app.post(prefix+'/students/notes',body(z.strictObject({student:uuid,notes:z.string().trim().max(2000)})),
    req=>security.run(req,async client=>{
      const { student,notes }=req.body;
      const {rows:[row]}=await client.query('select school_id from students where id=$1',[student]);
      if (!row) throw new Failure(404,'record_unavailable');
      await client.query('select app.set_class_teacher_notes($1,$2,$3)',[row.school_id,student,notes || null]);
      return {saved:true};
    },{write:true}));
}
