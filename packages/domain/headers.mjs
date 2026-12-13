export const jispBodyLimit = 64 * 1024 * 1024;
export const apiBodyLimit = 131072;
export const photoBodyLimit = 700000;
export const apiCsp = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
export const securityHeaders = {
  'strict-transport-security':'max-age=31536000',
  'referrer-policy':'no-referrer',
  'x-content-type-options':'nosniff',
  'permissions-policy':'camera=(), microphone=(), geolocation=()',
  'cross-origin-opener-policy':'same-origin',
  'cross-origin-resource-policy':'same-origin',
};
export const sessionCookie = (plane, demo = false) => '__Host-dnevnik3-' + (demo ? 'demo-' : '') + plane;
