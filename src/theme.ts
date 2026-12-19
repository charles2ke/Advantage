import { useCallback, useEffect, useRef, useState } from 'react'

export type Theme = 'light' | 'dark'

export const THEME_STORAGE_KEY = 'advantage.theme'

const DARK_QUERY = '(prefers-color-scheme: dark)'

function storage(): Storage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    return undefined
  }
}

/** The theme the customer picked, if they have picked one. */
export function storedTheme(): Theme | undefined {
  try {
    const value = storage()?.getItem(THEME_STORAGE_KEY)
    return value === 'light' || value === 'dark' ? value : undefined
  } catch {
    return undefined
  }
}

function systemTheme(): Theme {
  return typeof window !== 'undefined' && window.matchMedia?.(DARK_QUERY).matches ? 'dark' : 'light'
}

/** The chosen theme, falling back to the operating system setting. */
export function resolveTheme(): Theme {
  return storedTheme() ?? systemTheme()
}

export function applyTheme(theme: Theme): void {
  document.documentElement.dataset.theme = theme
  document.documentElement.style.colorScheme = theme
}

export function useTheme(): { theme: Theme; toggleTheme: () => void } {
  const [theme, setTheme] = useState<Theme>(resolveTheme)
  const hasChosenTheme = useRef(false)

  useEffect(() => {
    applyTheme(theme)
  }, [theme])

  // Follow the operating system until the customer makes a choice of their own.
  useEffect(() => {
    const query = window.matchMedia?.(DARK_QUERY)
    if (!query) {
      return
    }
    const onChange = () => {
      if (!hasChosenTheme.current && !storedTheme()) {
        setTheme(systemTheme())
      }
    }
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])

  const toggleTheme = useCallback(() => {
    hasChosenTheme.current = true
    setTheme((current) => {
      const next = current === 'dark' ? 'light' : 'dark'
      try {
        storage()?.setItem(THEME_STORAGE_KEY, next)
      } catch {
        // Storage can be full or blocked; the theme still changes for this visit.
      }
      return next
    })
  }, [])

  return { theme, toggleTheme }
}
