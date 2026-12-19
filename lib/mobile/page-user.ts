import { redirect } from 'next/navigation'
import { getUser } from '@/lib/supabase/get-user'
import { permissionLevel } from '@/lib/permissions/resolve'
import type { PermissionKey } from '@/lib/permissions/catalogue'

// The signed-in user for a phone page (/m): to the login otherwise. The
// tenant always comes from the session.

export interface MobileUser { tenantId: string; userId: string; name: string }

export async function mobileUser(): Promise<MobileUser> {
  const u = await getUser()
  if (!u?.session) redirect('/login')
  if (!u.user || !u.tenant_id) redirect('/auth/new-user')
  return { tenantId: u.tenant_id, userId: u.session.user.id, name: u.user.name }
}

export async function mayDo(me: MobileUser, action: PermissionKey): Promise<boolean> {
  return (await permissionLevel(me.tenantId, me.userId, action)) === 'allowed'
}
