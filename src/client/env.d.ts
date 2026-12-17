declare module 'react-dom' {
  import type { ReactNode, ReactPortal } from 'react'

  export function createPortal(
    children: ReactNode,
    container: Element | DocumentFragment,
    key?: string | null,
  ): ReactPortal
}
/**
 * Version literal substituted by tsdown (`define` in tsdown.config.ts).
 *
 * Declared rather than imported: the value only exists in the built bundle, and
 * importing package.json into a browser build would either bundle the whole
 * manifest or need Node resolution the page does not have.
 */
declare const __DOUBAO_PLUGIN_VERSION__: string
