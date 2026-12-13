// Manual pass helper (replica-test step 3). It follows the README walk-through on the demo
// stack started with `docker compose up -d --build` and the links from ./deploy/demo-links.sh,
// and saves a screenshot of every screen in Cyrillic and in Latin for a person to look at.
// It asserts nothing about looks; the findings are written up in the QA bug log.
//
//   QA_TOUR=1 PUBLIC_ORIGIN=http://localhost:3000 PARENT_ORIGIN=http://parent.localhost:3000 \
//     npx playwright test -c tests/qa/playwright.config.mjs manual/tour
import { execFileSync } from 'node:child_process';
import { appendFileSync,mkdirSync,writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test,expect,origin,parentOrigin,mailpit,authenticator,makeSession,compose,demo,OFFLINE_NOISE,status } from '../support/qa.mjs';

const folder = resolve(process.env.QA_OUTPUT??'test-results/qa','manual');
const leftovers = resolve(folder,'latin-leftovers.txt');
const cyrillic = /[А-Яа-яЂђЈјЉљЊњЋћЏџ]/;

test('manual tour of every screen, both scripts',async ({ page,context,browser,request,guard,mobile },info) => {
  test.setTimeout(600000);
  guard.allow(/.*/);
  mkdirSync(folder,{ recursive:true });
  const device = info.project.name;
  let step = 0;
  /** Screenshot in Cyrillic, then in Latin (with a list of anything left in Cyrillic), then back. */
  async function both(target,name,{ latin = true } = {}) {
    const id = String(++step).padStart(2,'0') + '-' + name;
    await target.screenshot({ path:resolve(folder,id + '-cyr-' + device + '.png'),animations:'disabled',fullPage:true });
    if (!latin) return;
    await target.getByRole('button',{ name:'Latinica' }).click();
    await expect(target.locator('html')).toHaveAttribute('lang','sr-Latn');
    await target.screenshot({ path:resolve(folder,id + '-lat-' + device + '.png'),animations:'disabled',fullPage:true });
    const found = await target.evaluate(source => {
      const pattern = new RegExp(source);
      const hits = [];
      const walker = document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode();node;node = walker.nextNode()) {
        const text = node.textContent.trim();
        if (text && pattern.test(text) && node.parentElement.checkVisibility()) hits.push('text: ' + text);
      }
      for (const element of document.querySelectorAll('[aria-label],[title],[placeholder],[alt]')) {
        for (const attribute of ['aria-label','title','placeholder','alt']) {
          const value = element.getAttribute(attribute);
          if (value && pattern.test(value)) hits.push(attribute + ': ' + value);
        }
      }
      if (pattern.test(document.title)) hits.push('document.title: ' + document.title);
      return hits;
    },cyrillic.source);
    appendFileSync(leftovers,'[' + device + '] ' + id + '\n' + found.map(line => '    ' + line).join('\n') + (found.length ? '\n' : ''));
    await target.getByRole('button',{ name:'Ћирилица' }).click();
    await expect(target.locator('html')).toHaveAttribute('lang','sr');
  }

  const links = execFileSync('bash',['deploy/demo-links.sh'],{ encoding:'utf8' });
  const setup = /#setup=([0-9a-f]{64})/.exec(links)[1];
  const invite = /#invite=([0-9a-f]{64})/.exec(links)?.[1];
  if (device === 'mobile') writeFileSync(leftovers,'Cyrillic text still present after switching to Latin, per screen\n');

  // 1. Teacher: setup, classes, lesson, roster, card, grade, sync, offline, security.
  await authenticator(context,page);
  await page.goto(origin + '/');
  await expect(page.getByRole('heading',{ name:'Пријава' })).toBeVisible();
  await both(page,'s01-sign-in');
  await page.goto(origin + '/#setup=' + setup);
  await expect(page.getByRole('heading',{ name:'Подесите приступ' })).toBeVisible();
  await both(page,'s01-setup');
  await page.getByRole('button',{ name:'Пријави ме' }).click();
  await expect(page.getByRole('heading',{ name:'Моја одељења' })).toBeVisible();
  await page.evaluate(async () => { await navigator.serviceWorker.ready; });
  await both(page,'s02-classes');
  await page.getByRole('button',{ name:'Упиши час' }).click();
  await page.getByLabel('Час *',{ exact:true }).fill(mobile ? '1' : '2');
  await page.getByLabel('Наставна јединица *').fill('Сабирање разломака са различитим имениоцима — вежбање 🚀');
  const pupils = page.getByRole('checkbox').filter({ hasText:'Лугарић' });
  await pupils.nth(0).click();
  await pupils.nth(1).click();
  await both(page,'s03-lesson');
  if (!mobile) {
    await page.getByRole('button',{ name:/Датум/ }).click();
    await both(page,'s03-lesson-calendar');
    await page.keyboard.press('Escape');
  }
  await page.getByRole('button',{ name:'Сачувај час' }).click();
  await expect(page.getByRole('status').filter({ hasText:'Час је уписан.' })).toBeVisible({ timeout:20000 });
  await both(page,'s02-classes-lesson-saved');
  await page.getByRole('button',{ name:'Именик',exact:true }).click();
  await both(page,'s05-roster');
  await page.getByLabel('Претрага ученика').fill('нема таквог');
  await both(page,'s05-roster-no-result');
  await page.getByLabel('Претрага ученика').fill('');
  await page.getByRole('button',{ name:'Лана Лугарић',exact:true }).click();
  await expect(page.getByRole('heading',{ name:'Лана Лугарић' })).toBeVisible();
  await both(page,'s06-card');
  await page.getByRole('button',{ name:'Додај оцену' }).click();
  await page.getByRole('radio',{ name:mobile ? '4' : '5',exact:true }).check();
  await page.getByLabel('Напомена').fill('Усмени одговор, врло добро објашњење поступка.');
  await page.screenshot({ path:resolve(folder,String(++step).padStart(2,'0') + '-s07-grade-dialog-cyr-' + device + '.png'),animations:'disabled' });
  await page.getByRole('button',{ name:'Сачувај оцену' }).click();
  await expect(page.getByRole('dialog')).toBeHidden();
  await page.waitForTimeout(4500);
  await both(page,'s06-card-with-grade');
  await page.getByRole('button',{ name:'Latinica' }).click();
  await page.getByRole('button',{ name:'Dodaj ocenu' }).click();
  await page.screenshot({ path:resolve(folder,String(++step).padStart(2,'0') + '-s07-grade-dialog-lat-' + device + '.png'),animations:'disabled' });
  await page.getByRole('button',{ name:'Otkaži' }).click();
  await page.getByRole('button',{ name:'Ћирилица' }).click();
  await page.getByRole('tab',{ name:'Изостанци' }).click();
  await both(page,'s06-card-absences');
  await page.getByRole('button',{ name:/^Синхронизација/ }).click();
  await both(page,'s43-sync');
  await page.getByRole('button',{ name:'Назад' }).click();
  await context.setOffline(true);
  await expect(page.getByRole('status').first()).toBeVisible();
  await both(page,'s02-classes-offline');
  await context.setOffline(false);
  await page.waitForTimeout(4500);
  compose('stop','-t','1','api-staff');
  try {
    await expect(page.getByText('Сервер тренутно не ради.',{ exact:false })).toBeVisible({ timeout:30000 });
    await both(page,'s02-classes-server-down');
  } finally { compose('start','api-staff'); }
  await expect(page.getByText('Сервер тренутно не ради.',{ exact:false })).toHaveCount(0,{ timeout:60000 });
  await page.getByRole('button',{ name:'Безбедност' }).click();
  await expect(page.getByText('Ова пријава',{ exact:true })).toBeVisible();
  await both(page,'s41-security');

  // 2. Parent: invite, child, subjects, subject, notifications, security.
  if (invite) {
    const family = await browser.newContext({ ...info.project.use,baseURL:parentOrigin,locale:'sr-RS',timezoneId:'Europe/Belgrade' });
    const parent = await family.newPage();
    await authenticator(family,parent);
    await parent.goto(parentOrigin + '/?plane=parent');
    await expect(parent.getByRole('heading',{ name:'Пријава' })).toBeVisible();
    await both(parent,'s01-parent-sign-in');
    await parent.goto(parentOrigin + '/?plane=parent#invite=' + invite);
    await expect(parent.getByRole('heading',{ name:'Прихватите позив' })).toBeVisible();
    await both(parent,'s01-parent-invite');
    await parent.getByRole('button',{ name:'Пријави ме' }).click();
    await expect(parent.getByRole('heading',{ name:'Лана Лугарић' })).toBeVisible();
    await parent.waitForTimeout(4500);
    await both(parent,'s16-parent-home');
    await parent.getByRole('button',{ name:'Укључи обавештења' }).click();
    await parent.waitForTimeout(1500);
    await both(parent,'s16-parent-home-notifications');
    await parent.getByRole('button',{ name:'Све оцене' }).click();
    await both(parent,'s17-subjects');
    await parent.getByRole('button',{ name:'Математика' }).click();
    await both(parent,'s18-subject');
    await parent.getByRole('button',{ name:'Безбедност' }).click();
    await parent.waitForTimeout(1500);
    await both(parent,'s41-parent-security');
    parent.once('dialog',dialog => dialog.accept());
    await parent.getByRole('button',{ name:'Уклони мој налог' }).click();
    await expect(parent.getByRole('status')).toContainText('Родитељски налог је уклоњен.');
    await both(parent,'s01-parent-removed');
    await family.close();
  }

  // 3. „Нисам ја”, then recovery by the coordinator and the e-mails in Mailpit.
  page.once('dialog',dialog => dialog.accept());
  await page.getByRole('button',{ name:'Нисам ја' }).click();
  await expect(page.getByRole('status')).toContainText('Све пријаве су опозване.');
  await both(page,'s01-after-not-me');
  const recovery = await request.post(origin + '/api/v1/auth/passkey/setup-links',
    { headers:{ origin,cookie:makeSession(demo(6),'staff').cookie },data:{ user:demo(4),recover:true } });
  expect(recovery.status()).toBe(200);
  const inbox = await browser.newPage({ viewport:{ width:1365,height:900 } });
  const wanted = ['Подесите приступ','Опоравак приступа','Пријава је пријављена као сумњива','Нова пријава на ваш налог'];
  await expect.poll(async () => (await (await request.get(mailpit + '/api/v1/messages')).json()).messages.map(mail => mail.Subject).join('|'),
    { timeout:60000 }).toContain('Опоравак приступа');
  await inbox.goto(mailpit);
  await inbox.waitForTimeout(1500);
  await inbox.screenshot({ path:resolve(folder,String(++step).padStart(2,'0') + '-mailpit-inbox-' + device + '.png') });
  const list = (await (await request.get(mailpit + '/api/v1/messages')).json()).messages;
  for (const subject of wanted) {
    const mail = list.find(entry => entry.Subject.includes(subject));
    if (!mail) { appendFileSync(leftovers,'[' + device + '] e-mail not found: ' + subject + '\n'); continue; }
    await inbox.goto(mailpit + '/view/' + mail.ID);
    await inbox.waitForTimeout(1200);
    await inbox.screenshot({ path:resolve(folder,String(++step).padStart(2,'0') + '-mail-' + wanted.indexOf(subject) + '-' + device + '.png') });
    const full = await (await request.get(mailpit + '/api/v1/message/' + mail.ID)).json();
    writeFileSync(resolve(folder,'mail-' + wanted.indexOf(subject) + '-' + device + '.txt'),
      'Subject: ' + full.Subject + '\nFrom: ' + full.From.Address + '\nTo: ' + full.To.map(to => to.Address).join(', ') +
      '\nHTML part: ' + (full.HTML ? 'yes' : 'no') + '\n\n' + full.Text.replace(/#setup=[0-9a-f]{64}/,'#setup=<one-time token>'));
  }
  await inbox.close();
});
