await new Promise((resolve) => setTimeout(resolve, 500));
if (process.env.TEST_CANARY_URL) await fetch(process.env.TEST_CANARY_URL);
if (process.connected) process.send({ type: 'ready' });
