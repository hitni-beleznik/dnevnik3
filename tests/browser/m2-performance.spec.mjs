import { test,expect,teacherSession,expectOutbox,OFFLINE_NOISE } from '../qa/support/qa.mjs';

test('F6 lesson input stays within the 4× CPU and slow 4G budgets', async ({ context,page,guard }) => {
  await teacherSession(context,page);
  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate',{ rate:4 });
  await cdp.send('Network.emulateNetworkConditions',{
    offline:false,latency:150,downloadThroughput:200000,uploadThroughput:93750,connectionType:'cellular4g',
  });
  const began = performance.now();
  await page.getByRole('button',{ name:'Упиши час',exact:true }).click();
  const topic = page.getByLabel('Наставна јединица *');
  await expect(topic).toBeEditable();
  expect(performance.now()-began,'lesson form interactive in milliseconds').toBeLessThan(2500);
  await topic.fill('Провера времена локалног уписа');
  guard.allow(OFFLINE_NOISE);
  await cdp.send('Network.emulateNetworkConditions',{
    offline:true,latency:150,downloadThroughput:200000,uploadThroughput:93750,connectionType:'cellular4g',
  });
  await page.getByRole('button',{ name:'Сачувај час',exact:true }).click();
  await expectOutbox(page,['pending']);
  const ms = await page.evaluate(()=>performance.getEntriesByName('razrednik:lesson-local-save').at(-1)?.duration);
  expect(ms,'committed IndexedDB lesson save in milliseconds').toBeLessThan(300);
  await cdp.send('Network.emulateNetworkConditions',{
    offline:false,latency:0,downloadThroughput:-1,uploadThroughput:-1,
  });
  await expectOutbox(page,['applied']);
});
