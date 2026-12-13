import { transaction } from '../api/db.mjs';
import { Failure } from '../api/request.mjs';
import { schoolScope } from '../api/m3-school.mjs';
import { importCsv } from '../api/m3-import.mjs';
import { unseal } from '../../packages/domain/deployment.mjs';

export function importTasks(jobsDb, importDb) {
  return async () => {
    await jobsDb.query("delete from app.csv_imports where created_at<now()-interval '1 day'");
    const { rows:[job] } = await jobsDb.query(`
      update app.csv_imports set state='running' where id=(
        select id from app.csv_imports where state<>'done' order by created_at,id limit 1
      ) returning id,school_id as school,school_year_id as year,envelope`);
    if (!job) return;
    try {
      const { keys, input } = JSON.parse(unseal(job.envelope));
      await transaction(importDb,async client=>{
        await client.query("set local jit=off; set local lock_timeout='3s'");
        await client.query(input.confirm ?
          "set local transaction_timeout='28s'; set local statement_timeout='26s'" :
          "set local transaction_timeout='8s'; set local statement_timeout='7s'");
        await client.query('select app.begin_request($1,$2)',keys);
        if (!(await client.query("select id from app.csv_imports where id=$1 and state='running' for update",[job.id])).rowCount) return;
        const scope=await schoolScope(client,job,['coordinator']);
        const report=await importCsv(client,scope,input);
        await client.query("update app.csv_imports set state='done',result=$2,envelope=null where id=$1",
          [job.id,{ status:200,...report }]);
      });
    } catch (error) {
      const result = error instanceof Failure ? { status:error.statusCode,error:error.publicCode } :
        error.code==='28000' ? { status:401,error:'session_required' } : { status:503,error:'import_unavailable' };
      await jobsDb.query("update app.csv_imports set state='done',result=$2,envelope=null where id=$1 and state<>'done'",[job.id,result]);
      if (!(error instanceof Failure)) console.error('csv_import_failed',error.code ?? error.name);
    }
  };
}
