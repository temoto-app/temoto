/**
 * The mark of "target field" for ASCII input in the search fields (TODO 463, ARCHITECTURE 4.5.11).
 *
 * Attach `{...ASCII_INPUT}` to a field to make it a target. focus / blur are watched in one place for the whole document (the renderer's
 * `ascii-input.ts`). **Only the search fields of the sidebar carry it** (owner decision 2026-12-23, TODO 1488): the filter of Files, and the
 * in-file, file-name and conversation searches. The list is checked in `test/ascii-input.test.ts`.
 */
export const ASCII_INPUT_ATTRIBUTE = 'data-ascii-input'

/** The mark spread onto a React field (`<input {...ASCII_INPUT} />`). */
export const ASCII_INPUT = { [ASCII_INPUT_ATTRIBUTE]: '' } as const

/** The target fields. */
export const ASCII_INPUT_SELECTOR = `[${ASCII_INPUT_ATTRIBUTE}]`
