import { defineConfig,devices } from '@playwright/test';

// QA suite (replica-test). One spec per flow; cases are numbered as in
// the QA test plan (F01-H1, F01-E3, F01-N2 ...). Run with `pnpm qa`.
export default defineConfig({
  testDir:'.',
  testMatch:/.*\.spec\.mjs$/,
  // The manual-pass screenshot tour runs only on request (QA_TOUR=1), against the README demo stack.
  testIgnore:process.env.QA_TOUR === '1' ? [] : ['**/manual/**'],
  outputDir:'../../test-results/qa/playwright',
  workers:1,
  fullyParallel:false,
  retries:0,
  timeout:90000,
  expect:{ timeout:15000 },
  reporter:[['list'],['json',{ outputFile:'../../test-results/qa/report.json' }]],
  use:{
    baseURL:process.env.PUBLIC_ORIGIN ?? 'http://localhost:3000',
    locale:'sr-RS',timezoneId:'Europe/Belgrade',
    trace:'retain-on-failure',screenshot:'only-on-failure',
    actionTimeout:12000,navigationTimeout:15000,
  },
  projects:[
    { name:'mobile',use:{ ...devices['Pixel 7'],browserName:'chromium' } },
    { name:'desktop',use:{ ...devices['Desktop Chrome'],viewport:{ width:1440,height:960 } } },
  ],
});
