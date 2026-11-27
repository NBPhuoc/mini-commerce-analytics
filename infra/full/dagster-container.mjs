// Docker's host-gateway alias is needed only by the isolated trace collector.
export function dagsterContainerArgs(baseArgs, collectorEnabled) {
  return collectorEnabled
    ? [...baseArgs, '--add-host=host.docker.internal:host-gateway']
    : baseArgs;
}
