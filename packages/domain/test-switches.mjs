import { demoBuild } from './build-mode.mjs';

export function assertRuntimeMode(env=process.env, demo=demoBuild) {
  if (demo) return;
  const switches=Object.entries(env)
    .filter(([key,value])=>/(?:^|_)TEST(?:_|$)/.test(key)&&value!==''&&value!==undefined)
    .map(([key])=>key);
  if (env.D3_PUBLIC_DEMO === '1') switches.push('D3_PUBLIC_DEMO');
  if (env.NODE_ENV==='test') switches.push('NODE_ENV');
  if (switches.length) throw new Error('Production build rejects test switches: '+switches.sort().join(', '));
}
