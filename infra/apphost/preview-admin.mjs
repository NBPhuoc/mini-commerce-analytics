import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = new URL('../../apps/admin/', import.meta.url);
const loadDependency = createRequire(new URL('package.json', root));
const { preview } = await import(
  pathToFileURL(loadDependency.resolve('vite')).href
);
await preview({
  root: fileURLToPath(root),
  preview: {
    host: '127.0.0.1',
    port: Number(process.env.PORT ?? 3001),
    strictPort: true,
  },
});
