import { spawn } from 'node:child_process';

// Compose restarts an exited process. Restart on a sustained loss of HTTP
// responsiveness too, while keeping database readiness separate.
const api = spawn(process.execPath,['apps/api/main.mjs'],{stdio:'inherit'});
let stopping = false;
let failures = 0;
const probe = setInterval(async ()=>{
  try {
    const response=await fetch('http://127.0.0.1:8080/healthz',{signal:AbortSignal.timeout(1500)});
    if (!response.ok) throw new Error('unhealthy');
    await response.body?.cancel();
    failures=0;
  } catch {
    if (++failures===3 && !stopping) {
      console.error('staff_healthcheck_restart');
      api.kill('SIGKILL');
    }
  }
},10000);
for (const signal of ['SIGINT','SIGTERM']) process.once(signal,()=>{
  stopping=true;
  clearInterval(probe);
  api.kill(signal);
});
api.on('exit',code=>process.exit(stopping?0:code||1));
api.on('error',()=>process.exit(1));
