/**
 * The shutdown as a registry (TODO 1382 stage 1, ARCHITECTURE 12.9 / 3).
 *
 * The order is a table of named steps grouped into phases (`ShutdownPlan`, the app's own table is `shutdown-plan.ts`). A service registers its own
 * stop **by the step's name** where it is created, so the place of the registration in `bootstrap` never decides the order: the table does.
 * Running the registry walks the table in order and calls whatever is registered for each step (nothing for a step nobody registered, which is
 * what `sessions?.stop()` on a `null` service did before). Each step is still caught on its own, the whole has the 30 s limit, and `quit` is
 * always called at the end - all of that is `shutdownWithin` (`shutdown.ts`), used as it is.
 *
 * Invariants it checks instead of leaving them to a comment:
 * - **Nothing that touches the DB runs after `db.close`.** Every registration says whether it touches the DB (`'db'` / `'no-db'`). A `'db'`
 *   registration is a type error for a step of a phase after the DB is closed, and throws at run time if a cast gets it through.
 * - The plan itself is checked when the registry is made: step names are unique and the phases go `open` -> `closes` -> `closed`.
 * - A step is registered at most once (a second registration is a programming error and throws).
 * - **Registration during the shutdown**: a step not reached yet still runs (the old list read each service when its step came, so a service
 *   made by a `bootstrap` still finishing was stopped as long as its step had not passed); a step already started or passed is refused (`false`)
 *   and never runs, as before.
 * - `run` twice runs once (the second call gets the first call's promise).
 *
 * Independent of electron (unit tests in `test/shutdown-registry.test.ts`).
 */
import { shutdownWithin, type ShutdownOptions, type ShutdownStep } from './shutdown.js'

/** Where the main DB stands while a phase runs. */
export type ShutdownDbState = 'open' | 'closes' | 'closed'

export interface ShutdownPhase {
  /** The name of the group (documentation and errors only; the log keeps the step names). */
  readonly phase: string
  readonly db: ShutdownDbState
  /** Step names, in the order they run. A step name is what `app.quit.step-failed` logs. */
  readonly steps: readonly string[]
}

export type ShutdownPlan = readonly ShutdownPhase[]

/** Every step name of a plan. */
export type ShutdownStepOf<P extends ShutdownPlan> = P[number]['steps'][number]

/** The steps that run while the DB is still open (or the step that closes it): the only ones a `'db'` registration may name. */
export type ShutdownDbStepOf<P extends ShutdownPlan> = Extract<P[number], { readonly db: 'open' | 'closes' }>['steps'][number]

/** Whether what a step stops can touch the DB (main's, or the index process's through a request). */
export type ShutdownDbUse = 'db' | 'no-db'

export type ShutdownRegistryState = 'idle' | 'running' | 'done'

/** Throws when the plan is not usable: a step name twice, or phases out of the `open` -> `closes` -> `closed` order. */
export function validateShutdownPlan(plan: ShutdownPlan): void {
  const seen = new Set<string>()
  const rank: Record<ShutdownDbState, number> = { open: 0, closes: 1, closed: 2 }
  let last = 0
  let closes = 0
  for (const phase of plan) {
    if (rank[phase.db] < last) throw new Error(`shutdown plan: phase ${phase.phase} (${phase.db}) comes after the DB was closed`)
    last = rank[phase.db]
    if (phase.db === 'closes') closes += 1
    for (const step of phase.steps) {
      if (seen.has(step)) throw new Error(`shutdown plan: step ${step} is listed twice`)
      seen.add(step)
    }
  }
  if (closes > 1) throw new Error('shutdown plan: more than one phase closes the DB')
}

export class ShutdownRegistry<P extends ShutdownPlan> {
  private readonly order: readonly string[]
  private readonly dbOf = new Map<string, ShutdownDbState>()
  private readonly handlers = new Map<string, () => unknown>()
  /** Index (in `order`) of the step that started last; a registration for it or an earlier one is refused. */
  private reached = -1
  private running: Promise<void> | null = null
  private finished = false

  constructor(plan: P) {
    validateShutdownPlan(plan)
    this.order = plan.flatMap((phase) => phase.steps)
    for (const phase of plan) for (const step of phase.steps) this.dbOf.set(step, phase.db)
  }

  /**
   * Register what step `step` does. `use` says whether it touches the DB: `'db'` is accepted only for a step that runs before the DB is closed
   * (or the one that closes it). Returns `false` (and the handler never runs) when the step has already started or passed, or the shutdown is over.
   */
  add(step: ShutdownDbStepOf<P>, use: 'db', run: () => unknown): boolean
  add(step: ShutdownStepOf<P>, use: 'no-db', run: () => unknown): boolean
  add(step: string, use: ShutdownDbUse, run: () => unknown): boolean {
    const db = this.dbOf.get(step)
    if (db === undefined) throw new Error(`shutdown: unknown step ${step}`)
    if (use === 'db' && db === 'closed') throw new Error(`shutdown: step ${step} touches the DB but runs after it is closed`)
    if (this.handlers.has(step)) throw new Error(`shutdown: step ${step} is registered twice`)
    if (this.finished || this.order.indexOf(step) <= this.reached) return false
    this.handlers.set(step, run)
    return true
  }

  /** Run every step of the plan in order, once. A second call returns the first call's promise (its options are ignored). */
  run(options: ShutdownOptions): Promise<void> {
    if (this.running !== null) return this.running
    const steps: ShutdownStep[] = this.order.map((name, index) => ({
      name,
      run: () => {
        this.reached = index
        return this.handlers.get(name)?.()
      }
    }))
    this.running = shutdownWithin(steps, options).finally(() => {
      this.finished = true
    })
    return this.running
  }

  get state(): ShutdownRegistryState {
    if (this.finished) return 'done'
    return this.running === null ? 'idle' : 'running'
  }

  /** The steps of the plan nobody registered (yet), in plan order. */
  unregistered(): ShutdownStepOf<P>[] {
    return this.order.filter((step) => !this.handlers.has(step)) as ShutdownStepOf<P>[]
  }
}
