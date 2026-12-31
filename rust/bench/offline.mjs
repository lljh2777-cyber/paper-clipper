// Used only as a test preload in child processes, never by the product.
import { routeNode, routeWorker } from './loopback.mjs';

const port = Number(process.env.PAPER_TEST_PORT);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Expected loopback replay port.');
globalThis.fetch = async () => { throw new Error('Unexpected fetch during offline replay.'); };
routeNode(port);
routeWorker(port);
