/** Small DOM lookups for the OOXML parts, by local name (some files use a namespace prefix such as `x:`). Moved out of `workbook.ts` in TODO 1502. */

/** A word of the file looked up in a table: only the table's own keys (`constructor` is on every object). */
export function own<T>(table: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined
}

export function childElements(parent: Element, local: string): Element[] {
  const out: Element[] = []
  for (let child = parent.firstElementChild; child !== null; child = child.nextElementSibling) {
    if (child.localName === local) out.push(child)
  }
  return out
}

export function firstChild(parent: Element, local: string): Element | null {
  for (let child = parent.firstElementChild; child !== null; child = child.nextElementSibling) {
    if (child.localName === local) return child
  }
  return null
}

export function descendants(parent: Element | Document, local: string): Element[] {
  return Array.from(parent.getElementsByTagNameNS('*', local))
}
