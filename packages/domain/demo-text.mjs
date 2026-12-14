export const demoText = script => script === 'latn' ? 'Primer teksta u demo režimu' : 'Пример текста у демо режиму';

const freeFields = new Set(['topic','note','reason','measure','work','descriptive','minutes']);

export function demoSyncPayload(payload,script) {
  if (Array.isArray(payload)) return payload.map(value=>demoSyncPayload(value,script));
  if (payload === null || typeof payload !== 'object') return payload;
  return Object.fromEntries(Object.entries(payload).map(([field,value])=>[
    field,freeFields.has(field)&&typeof value==='string'&&value.trim() ? demoText(script) : demoSyncPayload(value,script),
  ]));
}
