// Preloaded into the server process: e2e runs never reach a bank or quote provider.
globalThis.fetch = async () => { throw new Error('Network disabled in e2e tests'); };
