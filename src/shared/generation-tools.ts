/**
 * TODO 1522: whether the tools used to generate documents and videos (Python, ffmpeg) are on this machine. Shown in the "Agent CLI" section of
 * settings. The app never installs them; it only shows the command to copy.
 */

export type GenerationToolStatus =
  /** It ran. `version` is null when the output could not be parsed. */
  | { readonly state: 'found'; readonly version: string | null; readonly path: string }
  /** Not there. `installCommand` is for the person to run; the app does not run it. */
  | { readonly state: 'missing'; readonly installCommand: string }
  /** The check failed or timed out. */
  | { readonly state: 'unknown' }

export interface GenerationTools {
  readonly python: GenerationToolStatus
  readonly ffmpeg: GenerationToolStatus
}
