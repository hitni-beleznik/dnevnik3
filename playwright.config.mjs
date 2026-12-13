import { defineConfig,devices } from '@playwright/test';

export default defineConfig({
  testDir:'./tests/browser',
  outputDir:(process.env.VERIFY_OUTPUT ?? './test-results')+'/browser',
  workers:1,
  fullyParallel:false,
  timeout:100000,
  expect:{ timeout:15000 },
  use:{ baseURL:process.env.PUBLIC_ORIGIN ?? 'http://localhost:3000',trace:'retain-on-failure',actionTimeout:12000,navigationTimeout:12000 },
  projects:[
    { name:'mobile',use:{ ...devices['Pixel 7'],browserName:'chromium' } },
    { name:'desktop',use:{ ...devices['Desktop Chrome'],viewport:{ width:1440,height:960 } } },
  ],
});
