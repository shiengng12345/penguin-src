import { clsx, type ClassValue } from 'clsx'
import { twMerge } from 'tailwind-merge'

/** The same `cn` as Penguin's src/lib/utils.ts. */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs))
}
