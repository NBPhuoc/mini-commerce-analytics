const stages = new Set([
  'docker run',
  'docker exec',
  'docker port',
  'docker rm',
  'reset start postgres',
  'reset create database',
  'reset create table',
  'reset drop database',
  'reset verify database removal',
]);

export function recoveryStage(stage) {
  if (!stages.has(stage)) throw new Error('invalid recovery stage');
  return stage;
}

export function classifyFailure(result) {
  return result.error
    ? result.error.code === 'ETIMEDOUT'
      ? 'timeout'
      : 'spawn error'
    : result.signal
      ? 'terminated by signal'
      : Number.isInteger(result.status)
        ? `exit status ${result.status}`
        : 'unknown exit';
}
