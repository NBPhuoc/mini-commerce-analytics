import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createDiagnosticsContainer } from './diagnostics-container.mjs';

const id = 'a'.repeat(64);
const password = 'sensitive-synthetic-password';

function dockerFixture({
  collision = false,
  stage,
  failure,
  stubborn = false,
  portOutput,
} = {}) {
  const calls = [];
  const children = [];
  let container;
  let inspections = 0;
  const spawnDocker = (bin, args, options) => {
    assert.equal(bin, 'docker');
    assert.equal(options.env.POSTGRES_PASSWORD, password);
    calls.push(args);
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.signalCode = null;
    child.kills = [];
    child.unreferenced = false;
    child.unref = () => {
      child.unreferenced = true;
    };
    child.kill = (signal) => {
      child.kills.push(signal);
      if (!stubborn) {
        setImmediate(() => {
          child.signalCode = signal;
          child.emit('exit', null, signal);
          child.emit('close', null, signal);
        });
      }
      return true;
    };
    children.push(child);

    const inspect = args[0] === 'container' && args[1] === 'inspect';
    if (inspect) inspections++;
    const target =
      (stage === 'preflight' && args[1] === 'ls') ||
      (stage === 'launch' && args[0] === 'run') ||
      (stage === 'initial inspect' && inspect && inspections === 1) ||
      (stage === 'cleanup inspect' && inspect && inspections === 2) ||
      (stage === 'port' && args[0] === 'port') ||
      (stage === 'removal' && args[1] === 'rm');
    if (target && failure === 'timeout') return child;

    let output = '';
    let status = 0;
    if (target && failure === 'failure') {
      status = 1;
      output = password;
    } else if (target && failure === 'malformed') {
      output = `malformed ${password}`;
    } else if (target && failure === 'oversize') {
      output = password + 'x'.repeat(1024 * 1024);
    } else if (args[0] === 'container' && args[1] === 'ls') {
      output = collision ? `${'b'.repeat(64)}\n` : '';
    } else if (args[0] === 'run') {
      const name = args[args.indexOf('--name') + 1];
      const [key, value] = args[args.indexOf('--label') + 1].split('=');
      container = {
        Id: id,
        Name: `/${name}`,
        Config: { Labels: { [key]: value } },
      };
      output = `${id}\n`;
    } else if (inspect) {
      output = JSON.stringify([container]);
    } else if (args[0] === 'port') {
      output = portOutput ?? '127.0.0.1:32768\n';
    } else if (args[0] === 'container' && args[1] === 'rm') {
      output = id;
    } else {
      throw new Error('unexpected synthetic command');
    }
    setImmediate(() => {
      child.stdout.end(output);
      child.stderr.end(password);
      child.exitCode = status;
      child.emit('exit', status, null);
      child.emit('close', status, null);
    });
    return child;
  };
  return {
    calls,
    children,
    spawnDocker,
    replaceContainer(value) {
      container = value(container);
    },
  };
}

const create = (fixture) =>
  createDiagnosticsContainer({
    image: 'postgres@sha256:synthetic',
    password,
    spawnDocker: fixture.spawnDocker,
    timeoutMs: 20,
    killWaitMs: 20,
  });

test('owned fixture uses an isolated mount and removes only the inspected immutable ID', async () => {
  const docker = dockerFixture();
  const fixture = await create(docker);
  assert.equal(await fixture.port(), '32768');
  await fixture.cleanup();
  const run = docker.calls.find(([command]) => command === 'run');
  assert.deepEqual(
    run.slice(run.indexOf('--tmpfs'), run.indexOf('--tmpfs') + 2),
    ['--tmpfs', '/var/lib/postgresql/data'],
  );
  assert.equal(run[run.indexOf('--name') + 1], fixture.name);
  assert.equal(
    run[run.indexOf('--label') + 1],
    `com.mec.diagnostics-run=${fixture.runId}`,
  );
  assert.match(fixture.runId, /^[a-f0-9]{32}$/u);
  assert.equal(fixture.id, id);
  assert.deepEqual(docker.calls.at(-1), ['container', 'rm', '--force', id]);
});

test('preflight collision prevents launch and cleanup', async () => {
  const docker = dockerFixture({ collision: true });
  await assert.rejects(create(docker), /collision/u);
  assert.equal(docker.calls.length, 1);
});

for (const change of ['id', 'label', 'name']) {
  test(`cleanup refuses a changed ${change}`, async () => {
    const docker = dockerFixture();
    const fixture = await create(docker);
    docker.replaceContainer((container) => ({
      ...container,
      Id: change === 'id' ? password : container.Id,
      Name: change === 'name' ? `/${password}` : container.Name,
      Config:
        change === 'label'
          ? { Labels: { 'com.mec.diagnostics-run': password } }
          : container.Config,
    }));
    const reason = {
      id: 'ID changed',
      label: 'ownership changed',
      name: 'name changed',
    }[change];
    await assert.rejects(fixture.cleanup(), (error) => {
      assert.match(error.message, new RegExp(reason, 'u'));
      assert.doesNotMatch(error.message, new RegExp(password, 'u'));
      return true;
    });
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
    test(`${stage} ${failure} fails safely without exposing credentials`, async () => {
      const docker = dockerFixture({ stage, failure });
      let error;
      try {
        const container = await create(docker);
        await container.cleanup();
        assert.fail('expected failure');
      } catch (caught) {
        error = caught;
      }
      assert.doesNotMatch(String(error), new RegExp(password, 'u'));
      assert.notEqual(error.code, 'ERR_ASSERTION');
      const removals = docker.calls.filter((args) => args[1] === 'rm');
      assert.equal(removals.length, stage === 'removal' ? 1 : 0);
      if (stage === 'removal')
        assert.deepEqual(removals[0], ['container', 'rm', '--force', id]);
      if (failure === 'timeout')
        assert.deepEqual(docker.children.at(-1).kills, ['SIGKILL']);
      if (stage === 'launch' || stage === 'initial inspect')
        assert.match(
          error.message,
          /launch uncertain; preserve resources.*name=.*runId=/u,
        );
    });
  }
}

test('timeout waits only a bounded time for an unconfirmed local CLI exit', async () => {
  const docker = dockerFixture({
    stage: 'launch',
    failure: 'timeout',
    stubborn: true,
  });
  await assert.rejects(
    create(docker),
    /launch uncertain; preserve resources.*local CLI exit unconfirmed/u,
  );
  assert.deepEqual(docker.children.at(-1).kills, ['SIGKILL']);
  assert.equal(docker.children.at(-1).unreferenced, true);
  assert.equal(
    docker.calls.some((args) => args.includes('rm')),
    false,
  );
});

test('failed port lookup prevents any later cleanup', async () => {
  const docker = dockerFixture({ stage: 'port', failure: 'timeout' });
  const fixture = await create(docker);
  await assert.rejects(fixture.port(), /preserve resources/u);
  await assert.rejects(fixture.cleanup(), /preserve resources/u);
  assert.equal(
    docker.calls.some((args) => args.includes('rm')),
    false,
  );
});

test('spawn exceptions cannot disclose credentials', async () => {
  const docker = dockerFixture();
  const spawnDocker = () => {
    throw new Error(password);
  };
  await assert.rejects(create({ ...docker, spawnDocker }), (error) => {
    assert.match(error.message, /could not start/u);
    assert.doesNotMatch(String(error), new RegExp(password, 'u'));
    return true;
  });
});

test('an uncertain removal cannot be retried', async () => {
  const docker = dockerFixture({ stage: 'removal', failure: 'timeout' });
  const fixture = await create(docker);
  await assert.rejects(fixture.cleanup(), /daemon outcome uncertain/u);
  await assert.rejects(fixture.cleanup(), /preserve resources/u);
  assert.equal(docker.calls.filter((args) => args[1] === 'rm').length, 1);
});

test('cleanup refuses to race an in-flight port lookup', async () => {
  const docker = dockerFixture({ stage: 'port', failure: 'timeout' });
  const fixture = await create(docker);
  const port = fixture.port();
  await assert.rejects(fixture.cleanup(), /preserve resources/u);
  await assert.rejects(port, /preserve resources/u);
  assert.equal(
    docker.calls.some((args) => args.includes('rm')),
    false,
  );
});

for (const [index, output] of [
  '',
  '0.0.0.0:32768\n',
  '127.0.0.2:32768\n',
  '127.0.0.1:0\n',
  '127.0.0.1:65536\n',
  '127.0.0.1:01\n',
  ' 127.0.0.1:32768\n',
  '127.0.0.1:32768\n127.0.0.1:32769\n',
  `127.0.0.1:32768${password}`,
].entries()) {
  test(`invalid port mapping case ${index + 1} is rejected without disclosing output`, async () => {
    const docker = dockerFixture({ portOutput: output });
    const fixture = await create(docker);
    await assert.rejects(fixture.port(), (error) => {
      assert.match(error.message, /invalid container port mapping/u);
      assert.doesNotMatch(error.message, new RegExp(password, 'u'));
      return true;
    });
    await assert.rejects(fixture.cleanup(), /preserve resources/u);
    assert.equal(
      docker.calls.some((args) => args.includes('rm')),
      false,
    );
  });
}

for (const port of ['1', '65535']) {
  test(`accepts loopback port ${port}`, async () => {
    const docker = dockerFixture({ portOutput: `127.0.0.1:${port}\r\n` });
    const fixture = await create(docker);
    assert.equal(await fixture.port(), port);
    await fixture.cleanup();
  });
}

for (const stage of ['launch', 'port']) {
  test(`${stage} oversized stdout kills the CLI and preserves resources`, async () => {
    const docker = dockerFixture({ stage, failure: 'oversize' });
    let operation;
    if (stage === 'launch') operation = create(docker);
    else {
      const fixture = await create(docker);
      operation = fixture.port();
      await assert.rejects(operation, /exceeded stdout limit/u);
      await assert.rejects(fixture.cleanup(), /preserve resources/u);
    }
    if (stage === 'launch')
      await assert.rejects(operation, /exceeded stdout limit/u);
    assert.deepEqual(docker.children.at(-1).kills, ['SIGKILL']);
    assert.equal(
      docker.calls.some((args) => args.includes('rm')),
      false,
    );
  });
}

test('failed docker commands report the exit code without output', async () => {
  const docker = dockerFixture({ stage: 'launch', failure: 'failure' });
  await assert.rejects(create(docker), (error) => {
    assert.match(error.message, /exit code 1/u);
    assert.doesNotMatch(error.message, new RegExp(password, 'u'));
    return true;
  });
});

test('invalid launch IDs are reported without exposing stdout', async () => {
  const docker = dockerFixture({ stage: 'launch', failure: 'malformed' });
  await assert.rejects(create(docker), (error) => {
    assert.match(error.message, /invalid container ID/u);
    assert.doesNotMatch(error.message, new RegExp(password, 'u'));
    return true;
  });
});
