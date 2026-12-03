// Compteur d'installations de l'APK Android : un identifiant ANONYME par installation (tiré au hasard, sans lien avec le compte),
// envoyé au serveur une fois par jour avec la plateforme et la version. Aucune donnée personnelle.
// Sur le site web, ce fichier ne fait rien (isNative() est faux).
import { supabase } from './supabase'
import { isNative } from './native'

const ID_KEY = 'memoa-install-id'
const DAY_KEY = 'memoa-install-ping'

function newId(): string {
  const c = globalThis.crypto
  if (c && typeof c.randomUUID === 'function') return c.randomUUID()
  const b = new Uint8Array(16)
  c.getRandomValues(b)
  b[6] = (b[6] & 0x0f) | 0x40
  b[8] = (b[8] & 0x3f) | 0x80
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

/** Identifiant anonyme de cette installation (créé si besoin). null si le stockage est inaccessible. Sert au suivi d'abus de l'IA hors ligne. */
export function getInstallId(): string | null {
  try {
    let id = localStorage.getItem(ID_KEY)
    if (!id) { id = newId(); localStorage.setItem(ID_KEY, id) }
    return id
  } catch { return null }
}

/** À appeler au démarrage de l'APK : prévient le serveur au plus une fois par jour. Silencieux en cas d'échec (pas d'internet, etc.). */
export async function pingInstall(): Promise<void> {
  if (!isNative() || !supabase) return
  try {
    const today = new Date().toISOString().slice(0, 10)
    if (localStorage.getItem(DAY_KEY) === today) return
    const id = getInstallId()
    if (!id) return
    const version = (import.meta.env.VITE_APP_VERSION as string | undefined) ?? null
    const { error } = await supabase.rpc('register_app_install', { p_install_id: id, p_platform: 'android', p_version: version })
    if (!error) localStorage.setItem(DAY_KEY, today)
  } catch { /* rien : on réessaiera à la prochaine ouverture */ }
}
