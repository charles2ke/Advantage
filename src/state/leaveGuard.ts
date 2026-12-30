import { createContext } from 'react'

export type LeaveGuard = () => boolean

export const LeaveGuardContext = createContext<(guard: LeaveGuard) => () => void>(() => () => undefined)
