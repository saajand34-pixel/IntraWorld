// Public runtime configuration. Do not put secrets in this file.
//
// apiBaseUrl is the origin of the deployed Express API, for example
// "https://intraworld-api.vercel.app". Leave it empty when the API is served
// from the same origin as the page.
//
// web3formsAccessKey is the Web3Forms access key. Web3Forms access keys are
// public by design, and the email OTP call runs in the browser because the
// free plan does not allow server-side calls.
window.INTRAWORLD_CONFIG = Object.assign(
  {
    apiBaseUrl: "",
    web3formsAccessKey: "bb00ad90-e756-4918-b4b5-caf2bab0b818"
  },
  window.INTRAWORLD_CONFIG || {}
);
