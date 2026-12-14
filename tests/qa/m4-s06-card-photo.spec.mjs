// S06 — Student card: photo (upload checks, re-encoding, metadata, who can read it, caching),
// basic data and contacts by role, class-teacher notes, absences tab.
// The author's happy path is in m4-office.spec.mjs (`S06 photo re-encoding …`).
import { randomUUID } from 'node:crypto';
import { test,expect,compose,seedTeacher,seedGuardian,acceptedGuardian,seedLesson,authenticator,staffSignIn,scan,expectNoSideScroll,
  sql,one,today,shiftDate,origin,parentOrigin } from './support/qa.mjs';
import { apiSession,call,parentGet,assignColleague } from './support/m2.mjs';
import { office,scopeOf,seedRole,seedRegional,button } from './support/m3.mjs';
import { ok,status } from './support/m4qa.mjs';
// The image library of the API, used here only to build test pictures and to read the stored result.
import sharp from '../../apps/api/node_modules/sharp/dist/index.mjs';

const solid = (width,height,background = { r:200,g:100,b:50 }) => sharp({ create:{ width,height,channels:3,background } });
const upload = (request,who,student,buffer) => call(request,who,'POST','/students/photo',{ student,image:buffer.toString('base64') });
const staffPhoto = (request,who,student,query = '') => request.get(origin + '/api/v1/students/' + student + '/photo' + query,{ headers:{ cookie:who.cookie },failOnStatusCode:false });

test.describe('S06 student card and photo',() => {
  test('S06-E1 an uploaded photo is decoded and written again: no EXIF, GPS or colour profile, at most 512 px, upright, JPEG',async ({ request }) => {
    const data = seedTeacher();
    const secretary = seedRole(data.school,'secretary');
    const [pupil,second,third] = data.students;
    const phone = await solid(1600,1200).withExif({ IFD0:{ Make:'QA-Phone',Model:'Leak 1',Artist:'Петар Петровић' },
      IFD3:{ GPSLatitudeRef:'N',GPSLatitude:'44/1 49/1 0/1',GPSLongitudeRef:'E',GPSLongitude:'20/1 27/1 0/1' } }).withIccProfile('p3').jpeg().toBuffer();
    const before = await sharp(phone).metadata();
    expect(before.exif?.length,'the test picture carries EXIF').toBeGreaterThan(100);
    expect(phone.includes('QA-Phone')).toBe(true);
    await ok(upload(request,secretary,pupil.id,phone));
    const response = await staffPhoto(request,secretary,pupil.id);
    const stored = await response.body();
    const after = await sharp(stored).metadata();
    expect({ format:after.format,width:after.width,height:after.height }).toEqual({ format:'jpeg',width:512,height:384 });
    expect([after.exif,after.icc,after.xmp,after.iptc],'no metadata blocks').toEqual([undefined,undefined,undefined,undefined]);
    for (const trace of ['QA-Phone','Leak 1','GPS','Exif']) expect(stored.includes(trace),trace).toBe(false);
    expect(one('select octet_length(image) as size from app.pupil_photos where student_id=$1',[pupil.id]).size).toBe(stored.length);
    // A picture taken sideways (EXIF orientation 6) is stored upright.
    await ok(upload(request,secretary,second.id,await solid(300,100).withMetadata({ orientation:6 }).jpeg().toBuffer()));
    const turned = await sharp(await (await staffPhoto(request,secretary,second.id)).body()).metadata();
    expect([turned.width,turned.height,turned.orientation]).toEqual([100,300,undefined]);
    // PNG with transparency and WebP are accepted and flattened; a small picture is not enlarged.
    await ok(upload(request,secretary,third.id,await sharp({ create:{ width:64,height:48,channels:4,background:{ r:0,g:0,b:0,alpha:0 } } }).png().toBuffer()));
    const small = await sharp(await (await staffPhoto(request,secretary,third.id)).body()).metadata();
    expect([small.format,small.width,small.height,small.hasAlpha]).toEqual(['jpeg',64,48,false]);
    await ok(upload(request,secretary,third.id,await solid(700,700).webp().toBuffer()));
    expect(one('select count(*)::int as rows from app.pupil_photos where student_id=$1',[third.id]).rows,'a new photo replaces the old one').toBe(1);
    // The worst case for size: full-range noise still fits the stored limit.
    const noise = Buffer.alloc(512 * 512 * 3);
    for (let index = 0; index < noise.length; index++) noise[index] = (index * 2654435761 >>> 13) & 255;
    await ok(upload(request,secretary,third.id,await sharp(noise,{ raw:{ width:512,height:512,channels:3 } }).jpeg({ quality:85,chromaSubsampling:'4:4:4' }).toBuffer()));
    expect(one('select octet_length(image) as size from app.pupil_photos where student_id=$1',[third.id]).size).toBeLessThanOrEqual(200000);
  });

  test('S06-E2 refused uploads: too large, too many pixels, not JPEG, PNG or WebP, damaged, not a picture',async ({ request }) => {
    const data = seedTeacher();
    const secretary = seedRole(data.school,'secretary');
    const pupil = data.students[0].id;
    const cases = {
      '13 megapixels in a small file':await solid(4000,3300,'white').png().toBuffer(),
      GIF:await solid(10,10).gif().toBuffer(),
      TIFF:await solid(10,10).tiff().toBuffer(),
      SVG:Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><image href="file:///etc/passwd"/></svg>'),
      'a JPEG cut in half':(await solid(400,400).jpeg().toBuffer()).subarray(0,300),
      'PNG signature and nothing else':Buffer.from('89504e470d0a1a0a0000','hex'),
      text:Buffer.from('Ово није слика, али је довољно дугачко.'),
      'HTML with a script':Buffer.from('<html><script>alert(1)</script></html>'),
      '512 KiB and one byte':Buffer.concat([await solid(10,10).jpeg().toBuffer(),Buffer.alloc(512 * 1024)]),
    };
    for (const [name,buffer] of Object.entries(cases)) expect(await status(upload(request,secretary,pupil,buffer)),name).toBe(400);
    for (const [name,body] of Object.entries({ 'not base64':{ student:pupil,image:'***not base64***' },'no picture':{ student:pupil },
      'empty':{ student:pupil,image:'' },'unknown field':{ student:pupil,image:cases.GIF.toString('base64'),path:'../../etc' },'no pupil':{ image:cases.GIF.toString('base64') } }))
      expect(await status(call(request,secretary,'POST','/students/photo',body)),name).toBe(400);
    expect(await status(call(request,secretary,'POST','/students/photo',{ student:pupil,image:'A'.repeat(700100) })),'past the body limit of the photo route').toBe(413);
    expect(await status(call(request,secretary,'POST','/students/notes',{ student:pupil,notes:'A'.repeat(140000) })),'the larger limit is for the photo route only').toBe(413);
    expect(one('select count(*)::int as rows from app.pupil_photos where student_id=$1',[pupil]).rows).toBe(0);
    expect((await staffPhoto(request,secretary,pupil)).status(),'no photo yet').toBe(404);
    expect(await status(upload(request,secretary,randomUUID(),await solid(10,10).jpeg().toBuffer())),'no such pupil').toBe(403);
  });

  test('S06-N1 staff: the photo is for those who work with the pupil today; never for another school, a dead session or the public',async ({ request }) => {
    const data = seedTeacher(),other = seedTeacher();
    const secretary = seedRole(data.school,'secretary');
    const [pupil,grouped] = data.students;
    const picture = await solid(300,300).jpeg().toBuffer();
    // Who may store it: the secretary and the pupil's class teacher.
    const subjectTeacher = seedRole(data.school,'teacher',['Сава','Предметни']);
    assignColleague(data,{ teacher:subjectTeacher.id });
    const refused = { director:apiSession(data.director),coordinator:apiSession(data.coordinator),pedagogue:seedRole(data.school,'pedagogue'),
      'subject teacher':subjectTeacher,'teacher without the class':apiSession(data.colleague),'class teacher of another school':apiSession(other.teacher),
      'secretary of another school':seedRole(other.school,'secretary'),region:seedRegional() };
    for (const [role,who] of Object.entries(refused)) expect(await status(upload(request,who,pupil.id,picture)),role + ' upload').toBe(403);
    await ok(upload(request,apiSession(data.teacher),pupil.id,picture));
    await ok(upload(request,secretary,grouped.id,picture));
    // Who may read it.
    const readers = { 'class teacher':apiSession(data.teacher),'subject teacher':subjectTeacher,director:refused.director,coordinator:refused.coordinator,
      pedagogue:refused.pedagogue,secretary };
    for (const [role,who] of Object.entries(readers)) expect((await staffPhoto(request,who,pupil.id)).status(),role + ' read').toBe(200);
    for (const role of ['teacher without the class','class teacher of another school','secretary of another school','region'])
      expect((await staffPhoto(request,refused[role],pupil.id)).status(),role + ' read').toBe(404);
    const response = await staffPhoto(request,secretary,pupil.id);
    expect(response.headers()['cache-control']).toBe('no-store');
    expect(response.headers()['content-type']).toBe('image/jpeg');
    expect(response.headers()['x-content-type-options']).toBe('nosniff');
    expect(response.headers()['cross-origin-resource-policy']).toBe('same-origin');
    for (const header of ['etag','last-modified','expires','age']) expect(response.headers()[header],header).toBeUndefined();
    // No session, a session of the family plane, a revoked session.
    const path = '/api/v1/students/' + pupil.id + '/photo';
    const anonymous = await request.get(origin + path,{ failOnStatusCode:false });
    expect([anonymous.status(),anonymous.headers()['content-type']]).toEqual([401,expect.stringContaining('application/json')]);
    const family = apiSession(acceptedGuardian(pupil.id).parent,'parent');
    expect(await status(call(request,{ ...family,plane:'staff' },'GET','/students/' + pupil.id + '/photo'))).toBe(401);
    expect((await staffPhoto(request,secretary,pupil.id,'?v=1')).status(),'the cache-busting number').toBe(200);
    for (const query of ['?v=x','?download=1','?v=1&school=' + other.school]) expect((await staffPhoto(request,secretary,pupil.id,query)).status(),query).toBe(400);
    expect((await staffPhoto(request,secretary,'not-a-uuid')).status()).toBe(400);
    const teacher = apiSession(data.teacher);
    sql('update sessions set revoked_at=now() where id=$1',[teacher.session]);
    expect((await staffPhoto(request,teacher,pupil.id)).status()).toBe(401);
    // A pupil who left: nobody reads the photo any more.
    await ok(office(request,secretary,scopeOf(data)).post('register/leave',{ student:pupil.id,date:shiftDate(today(),-1),status:'left',reason:'Одлазак.' }));
    for (const [role,who] of Object.entries({ secretary,director:refused.director })) expect((await staffPhoto(request,who,pupil.id)).status(),role + ' after leaving').toBe(404);
  });

  test('S06-N2 family: a guardian with access reads the photo of the own child; another family, a switched-off or unaccepted guardian and a staff session do not',async ({ request }) => {
    const data = seedTeacher(),other = seedTeacher();
    const secretary = seedRole(data.school,'secretary');
    const [pupil,classmate] = data.students;
    const picture = await solid(300,300).jpeg().toBuffer();
    await ok(upload(request,secretary,pupil.id,picture));
    await ok(upload(request,secretary,classmate.id,picture));
    const own = apiSession(acceptedGuardian(pupil.id).parent,'parent');
    const classmates = apiSession(acceptedGuardian(classmate.id,{ name:['Друга','Породица'] }).parent,'parent');
    const elsewhere = apiSession(acceptedGuardian(other.students[0].id,{ name:['Трећа','Породица'] }).parent,'parent');
    const invited = seedGuardian(pupil.id,{ name:['Позван','Неприхваћен'] });
    const get = (who,student) => request.get(parentOrigin + '/papi/v1/children/' + student + '/photo',{ headers:{ cookie:who.cookie },failOnStatusCode:false });
    await expect.poll(async () => (await get(own,pupil.id)).status(),{ timeout:15000 }).toBe(200);
    const response = await get(own,pupil.id);
    expect(response.headers()['cache-control']).toBe('no-store');
    expect((await response.body()).subarray(0,3).toString('hex')).toBe('ffd8ff');
    expect((await get(own,classmate.id)).status(),'a classmate').toBe(404);
    expect((await get(classmates,pupil.id)).status(),'a family of the same class').toBe(404);
    expect((await get(elsewhere,pupil.id)).status(),'a family of another school').toBe(404);
    expect((await get(apiSession(invited.parent,'parent'),pupil.id)).status(),'an invitation that was not accepted').toBe(404);
    expect((await get(secretary,pupil.id)).status(),'a staff session on the family plane').toBe(401);
    expect((await request.get(parentOrigin + '/papi/v1/children/' + pupil.id + '/photo',{ failOnStatusCode:false })).status()).toBe(401);
    expect((await parentGet(request,own,'/students/' + pupil.id + '/details',() => true)).status,'the staff card is not on the family plane').toBe(404);
    expect((await parentGet(request,own,'/children/' + pupil.id + '/details',() => true)).status).toBe(404);
    const replay = action => compose('exec','-T','pg-standby','psql','-XAt','-U','postgres','-c','select pg_wal_replay_'+action+'()');
    replay('pause');
    try {
      sql('update guardians set access_enabled=false where student_id=$1 and user_id=$2',[pupil.id,own.user]);
      expect((await get(own,pupil.id)).status(),'access switched off while the standby is paused').toBe(404);
      sql('update guardians set access_enabled=true where student_id=$1 and user_id=$2',[pupil.id,own.user]);
      sql('update sessions set revoked_at=now() where id=$1',[own.session]);
      expect((await get(own,pupil.id)).status(),'revoked session while the standby is paused').toBe(401);
    } finally { replay('resume'); }
  });

  test('S06-E3 card data by role: date of birth and address for the class teacher and the office, contacts not for the pedagogue, notes for the class teacher alone',async ({ request }) => {
    const data = seedTeacher(),other = seedTeacher();
    const pupil = data.students[0];
    const secretary = seedRole(data.school,'secretary');
    const subjectTeacher = seedRole(data.school,'teacher',['Сава','Предметни']);
    assignColleague(data,{ teacher:subjectTeacher.id });
    acceptedGuardian(pupil.id,{ name:['Ненад','Искрић'] });
    seedGuardian(pupil.id,{ name:['Позвана','Мајка'] });
    sql("insert into student_private(school_id,student_id,birth_date,address) values($1,$2,'2015-03-04','Цара Душана 7, Демо насеље')",[data.school,pupil.id]);
    const details = who => call(request,who,'GET','/students/' + pupil.id + '/details');
    const teacher = apiSession(data.teacher);
    await ok(call(request,teacher,'POST','/students/notes',{ student:pupil.id,notes:'Носи наочаре, седи у првој клупи.' }));
    const full = { birth_date:'2015-03-04',address:'Цара Душана 7, Демо насеље' };
    const contact = [{ name:'Ненад Искрић',email:expect.stringContaining('@example.invalid') }];
    expect((await ok(details(teacher)))).toEqual({ ...full,notes:'Носи наочаре, седи у првој клупи.',photo:false,edit_photo:true,edit_notes:true,contacts:contact });
    expect((await ok(details(secretary)))).toEqual({ ...full,notes:null,photo:false,edit_photo:true,edit_notes:false,contacts:contact });
    for (const who of [apiSession(data.director),apiSession(data.coordinator)])
      expect((await ok(details(who)))).toEqual({ ...full,notes:null,photo:false,edit_photo:false,edit_notes:false,contacts:contact });
    expect((await ok(details(seedRole(data.school,'pedagogue'))))).toEqual({ ...full,notes:null,photo:false,edit_photo:false,edit_notes:false,contacts:[] });
    expect((await ok(details(subjectTeacher))),'a subject teacher sees neither private data nor contacts')
      .toEqual({ birth_date:null,address:null,notes:null,photo:false,edit_photo:false,edit_notes:false,contacts:[] });
    for (const who of [apiSession(data.colleague),apiSession(other.teacher),apiSession(other.director),seedRegional()]) expect(await status(details(who))).toBe(404);
    // Notes: the class teacher only, 2000 characters, emptied by an empty text.
    for (const who of [secretary,apiSession(data.director),subjectTeacher,apiSession(other.teacher)])
      expect([403,404]).toContain(await status(call(request,who,'POST','/students/notes',{ student:pupil.id,notes:'Туђа белешка' })));
    expect(await status(call(request,teacher,'POST','/students/notes',{ student:pupil.id,notes:'ж'.repeat(2001) }))).toBe(400);
    await ok(call(request,teacher,'POST','/students/notes',{ student:pupil.id,notes:'ж'.repeat(2000) }));
    await ok(call(request,teacher,'POST','/students/notes',{ student:pupil.id,notes:'<script>alert(1)</script> 😀' }));
    expect((await ok(details(teacher))).notes).toBe('<script>alert(1)</script> 😀');
    await ok(call(request,teacher,'POST','/students/notes',{ student:pupil.id,notes:'   ' }));
    expect((await ok(details(teacher))).notes).toBeNull();
  });

  test('S06-E4 on the card: data, photo and absences with the keyboard, wrong files explained before upload, both scripts, 320 px, no axe findings',async ({ page,context,request,mobile }) => {
    test.setTimeout(120000);
    const data = seedTeacher({ pupils:[['Александра-Милица-Јелисавета','Станисављевић-Петронијевић-Радосављевић'],['Ана','Белић']] });
    const pupil = data.students[0];
    acceptedGuardian(pupil.id,{ name:['Ненад','Искрић'] });
    sql("insert into student_private(school_id,student_id,birth_date,address,class_teacher_notes) values($1,$2,'2015-03-04',$3,'<b>Носи наочаре</b>')",
      [data.school,pupil.id,'Булевар краља Александра 73, улаз 2, стан 14, 11120 Београд (Звездара)']);
    seedLesson({ assignment:data.assignment,classId:data.classId,teacher:data.teacher,date:shiftDate(today(),-1),absent:[pupil.id] });
    await authenticator(context,page);
    await staffSignIn(page,data.setup);
    await button(page,'Именик').click();
    await page.getByRole('button',{ name:new RegExp(pupil.last_name) }).click();
    await page.getByRole('tab',{ name:'Оцене' }).focus();
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('tab',{ name:'Подаци' })).toHaveAttribute('aria-selected','true');
    await expect(page.getByText('Датум рођења · 04.03.2015.')).toBeVisible();
    await expect(page.getByText(/Булевар краља Александра 73/)).toBeVisible();
    await expect(page.getByText(/Ненад Искрић · .*@example\.invalid/)).toBeVisible();
    await expect(page.getByLabel('Приватна белешка разредног старешине'),'a note is text, not markup').toHaveValue('<b>Носи наочаре</b>');
    // Wrong files are explained on the device and never sent.
    const sent = [];
    page.on('request',outgoing => { if (outgoing.url().endsWith('/students/photo')) sent.push(outgoing.method()); });
    const file = page.getByLabel('Фотографија ученика');
    for (const wrong of [{ name:'spisak.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.4') },
      { name:'velika.jpg',mimeType:'image/jpeg',buffer:Buffer.alloc(512 * 1024 + 1) },{ name:'animacija.gif',mimeType:'image/gif',buffer:Buffer.from('GIF89a') }]) {
      await file.setInputFiles(wrong);
      await button(page,'Сачувај фотографију').click();
      await expect(page.getByRole('status').filter({ hasText:'Изаберите JPEG, PNG или WebP до 512 КБ.' })).toBeVisible();
    }
    expect(sent).toEqual([]);
    await file.setInputFiles({ name:'ucenik.jpg',mimeType:'image/jpeg',buffer:await solid(900,1200).jpeg().toBuffer() });
    await button(page,'Сачувај фотографију').click();
    await expect(page.getByRole('status').filter({ hasText:'Сачувано.' })).toBeVisible();
    const photo = page.getByRole('img',{ name:pupil.first_name + ' ' + pupil.last_name });
    await expect(photo).toBeVisible();
    await expect.poll(() => photo.evaluate(image => image.complete && image.naturalWidth)).toBe(384);
    expect(sent).toEqual(['POST']);
    await scan(page,'S06 data tab');
    await expectNoSideScroll(page);
    // The photo is not kept by the browser cache or the service worker.
    const stored = await page.evaluate(async () => {
      const names = await caches.keys();
      const hits = [];
      for (const name of names) for (const entry of await (await caches.open(name)).keys()) if (/photo|details|students/.test(entry.url)) hits.push(entry.url);
      return hits;
    });
    expect(stored).toEqual([]);
    await page.keyboard.press('Escape');
    await page.getByRole('tab',{ name:'Подаци' }).focus();
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('tab',{ name:'Изостанци' })).toHaveAttribute('aria-selected','true');
    await expect(page.getByRole('tabpanel')).toContainText(/Математика|час/);
    await scan(page,'S06 absences tab');
    await button(page,'Latinica').click();
    await page.getByRole('tab',{ name:'Podaci' }).click();
    await expect(page.getByText('Datum rođenja · 04.03.2015.')).toBeVisible();
    await expect(page.getByText(/Bulevar kralja Aleksandra 73/)).toBeVisible();
    await scan(page,'S06 data tab, Latin');
    if (mobile) {
      for (const width of [320,360]) {
        await page.setViewportSize({ width,height:780 });
        await expectNoSideScroll(page);
      }
    }
  });
});
