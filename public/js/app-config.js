// Public runtime configuration. Do not put secrets in this file.
//
// apiBaseUrl is the origin of the deployed Express API, for example
// "https://intraworld-api.vercel.app". Leave it empty when the API is served
// from the same origin as the page.
window.INTRAWORLD_CONFIG = Object.assign(
  { apiBaseUrl: "" },
  window.INTRAWORLD_CONFIG || {}
);
