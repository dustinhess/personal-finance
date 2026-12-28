// Preloaded into the server process: e2e runs never reach a bank or quote provider.
import dns from 'node:dns';
import https from 'node:https';
https.request = () => { throw new Error('Network disabled in e2e tests'); };
dns.promises.lookup = async () => { throw new Error('Network disabled in e2e tests'); };
globalThis.fetch = async () => { throw new Error('Network disabled in e2e tests'); };
