'use client'

import { usePathname } from 'next/navigation'
import { Toaster } from 'sonner'

/**
 * On the authentication pages the theme toggle sits in the top-right corner, where toasts
 * appear: there they start just below it (Sonner's defaults are 24px, 16px on phones).
 */
const BELOW_AUTH_TOGGLE = { desktop: { top: 72 }, mobile: { top: 60 } }

export const SonnerToaster = () => {
  const auth = usePathname()?.startsWith('/auth') ?? false
  return <Toaster richColors position="top-right" offset={auth ? BELOW_AUTH_TOGGLE.desktop : undefined} mobileOffset={auth ? BELOW_AUTH_TOGGLE.mobile : undefined} />
}
