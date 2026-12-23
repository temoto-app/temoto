/**
 * TODO 1491: a scheduled run gave up because aios is shutting down, before a conversation was made. Nothing was sent and nothing is left behind, so
 * `JobScheduler` puts the job back as it was and the next launch catches the run up. A run that fails after its conversation was made is not this:
 * running it again could do the same work twice.
 */
export class RunNotStartedError extends Error {
  constructor() {
    super('aios is shutting down')
    this.name = 'RunNotStartedError'
  }
}
