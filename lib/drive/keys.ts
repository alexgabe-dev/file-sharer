'use client'

import { useSyncExternalStore } from 'react'

// Shortcut labels follow the platform: ⌘ ⌥ ⇧ on Apple devices, Ctrl/Alt/Shift elsewhere.
const subscribe = () => () => {}
const detect = () => /Mac|iPhone|iPad|iPod/.test(navigator.userAgent)
export function useIsMac() {
  return useSyncExternalStore(subscribe, detect, () => false)
}

export type Keys = { mod: string; alt: string; shift: string; del: string; enter: string }
export const keyLabels = (mac: boolean): Keys => mac
  ? { mod: '⌘', alt: '⌥', shift: '⇧', del: '⌫', enter: '↵' }
  : { mod: 'Ctrl+', alt: 'Alt+', shift: 'Shift+', del: 'Del', enter: '↵' }
