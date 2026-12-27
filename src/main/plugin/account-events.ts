/**
 * What happens in the rest of the app when an extension's account signs in, signs out, or is replaced (TODO 952 / 1264 / 1477 / 1492, ARCHITECTURE 7.5).
 * Kept apart from `src/main/index.ts` so the tests drive the same steps.
 *
 * An account **ends** when it signs out and when another one takes its place without a sign-out. Everything here is synchronous, so nothing can come
 * between the steps: from this moment on, what the old account's runs still ask for is refused (`PluginTaskInvoker.reset`), and the events accepted
 * for it start no conversation (`accountEnded`). Signing in to the same account again (an expired sign-in) ends nothing.
 */
import type { AccountSwap } from '../capability/credentials.js'

export interface AccountEventTargets {
  /** The trigger queue; the table alone while the service does not exist yet (launch). */
  readonly triggers: () => {
    accountEnded(pluginId: string, account: string | null): void
    accountStarted(pluginId: string, account: string | null): void
  }
  /** Discards the resume position (historyId and the like) and draws the line between the calls. */
  readonly tasks: { reset(pluginId: string): void }
  /** Sidebar rows and the status badge that came from the account. */
  readonly surfaces: { clear(pluginId: string): void }
  /** Runs the extension's tasks soon: a new account is read, or the extension puts back its "sign in" guidance. */
  readonly wake: (pluginId: string) => void
}

export interface AccountEvents {
  onSignedIn(pluginId: string, swap: AccountSwap): void
  onSignedOut(pluginId: string, account: string | null): void
}

export function createAccountEvents(targets: AccountEventTargets): AccountEvents {
  const end = (pluginId: string, account: string | null): void => {
    targets.triggers().accountEnded(pluginId, account)
    targets.tasks.reset(pluginId)
    targets.surfaces.clear(pluginId)
  }
  return {
    onSignedIn: (pluginId, swap) => {
      if (swap.replaced === 'other') end(pluginId, swap.previous)
      targets.triggers().accountStarted(pluginId, swap.account)
      targets.wake(pluginId)
    },
    onSignedOut: (pluginId, account) => {
      end(pluginId, account)
      targets.wake(pluginId)
    }
  }
}
