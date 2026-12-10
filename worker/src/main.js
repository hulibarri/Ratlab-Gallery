// Worker entry point. It exports ONLY the fetch/scheduled handler and the Durable Object class, because the Workers
// runtime (workerd) rejects any other export from the main module. Everything else lives in index.js, which the tests import.
export { default, Watcher } from './index.js';
