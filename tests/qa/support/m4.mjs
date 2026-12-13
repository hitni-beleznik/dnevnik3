import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect,scan,expectNoSideScroll } from './qa.mjs';
import { button } from './m3.mjs';

export const m4Folder=info=>resolve(process.env.QA_OUTPUT??'test-results/qa','m4',info.project.name);

export async function captureM4(page,info,file) {
  const output=m4Folder(info);
  mkdirSync(output,{recursive:true});
  await expectNoSideScroll(page);
  await scan(page,file);
  await page.evaluate(()=>window.scrollTo(0,0));
  await page.screenshot({path:resolve(output,file+'-cyr.png'),fullPage:true,animations:'disabled'});
  await button(page,'Latinica').click();
  await expect(page.locator('html')).toHaveAttribute('lang','sr-Latn');
  await expectNoSideScroll(page);
  await scan(page,file+' Latin');
  await page.screenshot({path:resolve(output,file+'-lat.png'),fullPage:true,animations:'disabled'});
  await page.emulateMedia({colorScheme:'dark'});
  await scan(page,file+' dark Latin');
  await button(page,'Ћирилица').click();
  await scan(page,file+' dark Cyrillic');
  await page.emulateMedia({colorScheme:'light'});
}
