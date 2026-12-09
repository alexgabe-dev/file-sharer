'use client'

import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react'
import { authLogin, authLogout, authSession, type AuthRole, type SecondFactorChallenge } from '@/lib/api/client'

type AuthStatus = 'loading' | 'unauthenticated' | 'authenticated'

type AuthState = {
  status: AuthStatus
  role: AuthRole
  /** Resolves with the second step when the password alone does not sign in. */
  login: (password: string) => Promise<SecondFactorChallenge | null>
  logout: () => Promise<void>
  refresh: () => Promise<void>
}

const AuthContext = createContext<AuthState | null>(null)

export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<AuthStatus>('loading')
  const [role, setRole] = useState<AuthRole>('member')

  const refresh = useCallback(async () => {
    try {
      const session = await authSession()
      setRole(session.role ?? 'owner')
      setStatus(session.authenticated ? 'authenticated' : 'unauthenticated')
    } catch {
      setStatus('unauthenticated')
    }
  }, [])

  useEffect(() => { void refresh() }, [refresh])

  const login = useCallback(async (password: string) => {
    const result = await authLogin(password)
    if (!result.authenticated && result.secondFactor) return result.secondFactor
    await refresh()
    return null
  }, [refresh])

  const logout = useCallback(async () => {
    try { await authLogout() } catch { /* ignore */ }
    setStatus('unauthenticated')
  }, [])

  return <AuthContext.Provider value={{ status, role, login, logout, refresh }}>{children}</AuthContext.Provider>
}

export function useAuth(): AuthState {
  const context = useContext(AuthContext)
  if (!context) throw new Error('useAuth must be used within AuthProvider')
  return context
}
