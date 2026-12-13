export function createAutomatedRuntimeTransition<T>(
  apply: (options: T, isCurrent: () => boolean) => Promise<void>,
  onError: (error: unknown) => void,
) {
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function cancel() {
    generation++;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  }

  function run(options: T) {
    cancel();
    const requestedGeneration = generation;
    return apply(options, () => requestedGeneration === generation);
  }

  function schedule(options: T, delayMs: number) {
    cancel();
    const requestedGeneration = generation;
    timer = setTimeout(() => {
      timer = undefined;
      void apply(options, () => requestedGeneration === generation).catch(onError);
    }, delayMs);
  }

  return { run, schedule, cancel };
}
