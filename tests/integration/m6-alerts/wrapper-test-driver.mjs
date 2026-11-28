import { fileURLToPath } from 'node:url';
import { runFixture } from './run-safe.mjs';
if (process.env.WRAPPER_TEST_MODE === 'permit-cancel') {
  const log = console.log;
  console.log = (...args) => {
    log(...args);
    if (String(args[0]).includes('M3 carts, quantity race'))
      setTimeout(() => process.emit('SIGINT'), 100);
  };
}

if (process.env.WRAPPER_TEST_MODE === 'cancel') {
  setTimeout(() => process.emit('SIGINT'), 500);
}
process.exitCode = await runFixture(
  fileURLToPath(new URL('./wrapper-test-child.mjs', import.meta.url)),
);
