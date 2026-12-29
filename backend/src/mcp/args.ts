import type { McpAuth } from './oauth'
import type { BlogContext } from '../blog/tools'

/** What a connector tool is, and the argument checks every tool shares (storage and blog alike). */

export type ApiCall = <T = unknown>(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, body?: unknown, contentType?: string) => Promise<T>
export type ApiBytes = (url: string) => Promise<{ data: Buffer; type: string }>

export type ToolContext = {
  api: ApiCall
  bytes: ApiBytes
  auth: McpAuth
  appUrl: string
  /** The blog (vizitor.hu CMS); null when it is not configured. */
  blog: BlogContext | null
  /** The bytes of a file in the storage (for tools that take one, like the blog's image upload). */
  storedFile: (path: string, space: unknown, maxBytes: number) => Promise<{ name: string; data: Buffer }>
  /** A short-lived direct download link for a file or a folder (ZIP). */
  downloadLink: (spaceToken: string, kind: 'file' | 'folder', id: string) => string
}

export type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }
export type ToolResult = { content: Content[]; isError?: boolean }

export class ToolError extends Error {}

export type Args = Record<string, unknown>
export type Tool = {
  name: string
  title: string
  description: string
  inputSchema: Record<string, unknown>
  /** Which permission it needs: the storage's or the blog's (chosen separately on the approval page). */
  area?: 'files' | 'blog'
  write: boolean
  destructive?: boolean
  /** Its effect is visible to the public (vizitor.hu). */
  openWorld?: boolean
  run: (args: Args, ctx: ToolContext) => Promise<unknown>
}

// ---- Argument helpers -------------------------------------------------------------------

export function str(args: Args, key: string, options: { optional: true; max?: number }): string | undefined
export function str(args: Args, key: string, options?: { optional?: false; max?: number }): string
export function str(args: Args, key: string, options: { optional?: boolean; max?: number } = {}) {
  const value = args[key]
  if (value === undefined || value === null || value === '') {
    if (options.optional) return undefined
    throw new ToolError(`Missing argument: ${key}`)
  }
  if (typeof value !== 'string') throw new ToolError(`${key} must be a string.`)
  if (value.length > (options.max ?? 1000)) throw new ToolError(`${key} is too long.`)
  return value
}
export function strList(args: Args, key: string): string[] {
  const value = args[key]
  const list = typeof value === 'string' ? [value] : value
  if (!Array.isArray(list) || list.length === 0 || list.length > 200 || !list.every((item) => typeof item === 'string' && item.length <= 1000)) throw new ToolError(`${key} must be a list of 1–200 paths or ids.`)
  return list as string[]
}
export function num(args: Args, key: string, fallback: number, min: number, max: number) {
  const value = args[key]
  if (value === undefined || value === null) return fallback
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) throw new ToolError(`${key} must be between ${min} and ${max}.`)
  return parsed
}
export const bool = (args: Args, key: string) => (args[key] === undefined || args[key] === null ? undefined : args[key] === true || args[key] === 'true')
