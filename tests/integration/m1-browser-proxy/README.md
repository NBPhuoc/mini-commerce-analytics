# M1 browser proxy integration

Build the contracts package, then run the isolated real-HTTP boundary tests:

```sh
pnpm --filter @mec/contracts build
node --test tests/integration/m1-browser-proxy/run.mjs
```

The test starts ephemeral loopback HTTP servers for both proxy and upstream. It uses only synthetic credentials and does not require business services or environment secrets.
