import assert from 'node:assert/strict';
import test from 'node:test';
import { createDiagnosticsContainer } from './diagnostics-container.mjs';

const id = 'a'.repeat(64);

function dockerFixture({ collision = false, launch = 'ok' } = {}) {
  const calls = [];
  let container;
  const runDocker = (_bin, args) => {
    calls.push(args);
    if (args[0] === 'container' && args[1] === 'ls')
      return { status: 0, stdout: collision ? `${'b'.repeat(64)}\n` : '' };
    if (args[0] === 'run') {
      const name = args[args.indexOf('--name') + 1];
      const [key, value] = args[args.indexOf('--label') + 1].split('=');
      container = {
        Id: id,
        Name: `/${name}`,
        Config: { Labels: { [key]: value } },
      };
      if (launch !== 'ok') return { status: null, error: { code: launch } };
      return { status: 0, stdout: `${id}\n` };
    }
    if (args[0] === 'container' && args[1] === 'inspect')
      return { status: 0, stdout: JSON.stringify([container]) };
    if (args[0] === 'port') return { status: 0, stdout: '127.0.0.1:32768\n' };
    if (args[0] === 'container' && args[1] === 'rm')
      return { status: 0, stdout: id };
    throw new Error(`unexpected command ${args.join(' ')}`);
  };
  return {
    calls,
    runDocker,
    replaceContainer(value) {
      container = value(container);
    },
  };
}

const create = (fixture) =>
  createDiagnosticsContainer({
    image: 'postgres@sha256:synthetic',
    password: 'synthetic',
    runDocker: fixture.runDocker,
  });

test('owned fixture uses an isolated data mount and removes only the inspected immutable ID', () => {
  const docker = dockerFixture();
  const fixture = create(docker);
  assert.equal(fixture.port(), '32768');
  fixture.cleanup();
  const run = docker.calls.find(([command]) => command === 'run');
  assert.deepEqual(
    run.slice(run.indexOf('--tmpfs'), run.indexOf('--tmpfs') + 2),
    ['--tmpfs', '/var/lib/postgresql/data'],
  );
  assert.match(
    run[run.indexOf('--label') + 1],
    /^com\.mec\.diagnostics-run=[a-f0-9]{32}$/u,
  );
  assert.deepEqual(docker.calls.at(-1), ['container', 'rm', '--force', id]);
});

test('preflight collision prevents launch and cleanup', () => {
  const docker = dockerFixture({ collision: true });
  assert.throws(() => create(docker), /collision/u);
  assert.equal(docker.calls.length, 1);
});

for (const launch of ['ETIMEDOUT', 'failure']) {
  test(`uncertain launch ${launch} preserves all resources`, () => {
    const docker = dockerFixture({ launch });
    assert.throws(() => create(docker), /launch uncertain/u);
    assert.equal(
      docker.calls.some((args) => args.includes('rm')),
      false,
    );
  });
}

for (const change of ['id', 'label', 'name']) {
  test(`cleanup refuses a changed ${change}`, () => {
    const docker = dockerFixture();
    const fixture = create(docker);
    docker.replaceContainer((container) => ({
      ...container,
      Id: change === 'id' ? 'b'.repeat(64) : container.Id,
      Name: change === 'name' ? '/foreign' : container.Name,
      Config: change === 'label' ? { Labels: {} } : container.Config,
    }));
    assert.throws(() => fixture.cleanup());
    assert.equal(
      docker.calls.some((args) => args.includes('rm')),
      false,
    );
  });
}

for (const stage of [
  'preflight',
  'launch',
  'initial inspect',
  'cleanup inspect',
  'removal',
]) {
  for (const failure of ['failure', 'timeout', 'malformed']) {
    if (stage === 'removal' && failure === 'malformed') continue;
    test(`${stage} ${failure} fails safely`, () => {
      const docker = dockerFixture();
      let inspections = 0;
      const runDocker = (bin, args, options) => {
        const inspect = args[0] === 'container' && args[1] === 'inspect';
        if (inspect) inspections++;
        const target =
          (stage === 'preflight' && args[1] === 'ls') ||
          (stage === 'launch' && args[0] === 'run') ||
          (stage === 'initial inspect' && inspect && inspections === 1) ||
          (stage === 'cleanup inspect' && inspect && inspections === 2) ||
          (stage === 'removal' && args[1] === 'rm');
        if (!target) return docker.runDocker(bin, args, options);
        docker.calls.push(args);
        if (failure === 'malformed') return { status: 0, stdout: 'malformed' };
        return {
          status: failure === 'timeout' ? null : 1,
          error: { code: failure },
        };
      };
      const fixture = { ...docker, runDocker };
      if (stage === 'cleanup inspect' || stage === 'removal') {
        const container = create(fixture);
        assert.throws(() => container.cleanup());
      } else {
        assert.throws(() => create(fixture));
      }
      const removals = docker.calls.filter((args) => args[1] === 'rm');
      assert.equal(removals.length, stage === 'removal' ? 1 : 0);
      if (stage === 'removal')
        assert.deepEqual(removals[0], ['container', 'rm', '--force', id]);
    });
  }
}
