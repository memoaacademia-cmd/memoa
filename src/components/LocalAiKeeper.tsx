// Garde l'IA hors ligne à jour en arrière-plan (APK Android seulement ; sur le site web ce composant ne fait rien).
//  - Avec internet : renouvelle la marge de 4 jours (si le droit est actif).
//  - Sans internet, si l'IA est prête : charge le modèle à l'avance (environ 30 s) pour que la première réponse soit rapide.
//  - Pendant l'installation : affiche un petit bandeau d'avancement sur toutes les pages (sauf l'écran de l'IA hors ligne).
import { useEffect, useState, useSyncExternalStore } from 'react'
import { useAuth } from '../lib/auth'
import { pingInstall } from '../lib/installs'
import { getInstall, isLocalAiSupported, isModelInstalled, loadLocalModel, localAiGate, renewLocalAi, subscribeInstall } from '../lib/localai'

function InstallBanner({ uid }: { uid: string }) {
  const dl = useSyncExternalStore(subscribeInstall, getInstall)
  const [hash, setHash] = useState(() => window.location.hash)
  useEffect(() => {
    const f = () => setHash(window.location.hash)
    window.addEventListener('hashchange', f)
    return () => window.removeEventListener('hashchange', f)
  }, [])
  const [doneSeen, setDoneSeen] = useState(false)
  useEffect(() => {
    if (dl.phase !== 'done') { setDoneSeen(false); return }
    const t = window.setTimeout(() => setDoneSeen(true), 6000) // « prête ✓ » disparaît tout seul
    return () => window.clearTimeout(t)
  }, [dl.phase])
  if (dl.uid !== uid || hash.includes('ia-hors-ligne') || (dl.phase === 'done' && doneSeen)) return null
  const running = dl.phase === 'downloading' || dl.phase === 'loading'
  if (!running && dl.phase !== 'error' && dl.phase !== 'done') return null
  const text = dl.phase === 'downloading' ? `IA hors ligne : téléchargement ${dl.pct} %` + (dl.attempt > 1 ? ` (essai ${dl.attempt}/3)` : '')
    : dl.phase === 'loading' ? 'IA hors ligne : mise en route…'
    : dl.phase === 'done' ? 'IA hors ligne prête ✓'
    : 'IA hors ligne : téléchargement interrompu. Touche ici pour voir pourquoi.'
  return (
    <a href="#/ia-hors-ligne" role="status" style={{
      position: 'fixed', left: 12, right: 12, bottom: 84, zIndex: 60, padding: '10px 14px', borderRadius: 14,
      background: 'var(--surface)', color: 'var(--text)', border: '1px solid var(--line-strong)', textDecoration: 'none', fontSize: 14, fontWeight: 600,
      boxShadow: '0 6px 20px rgba(0,0,0,.25)', display: 'block'
    }}>
      {text}
      {dl.phase === 'downloading' && <div className="bar" style={{ marginTop: 8 }} aria-hidden="true"><i style={{ width: dl.pct + '%' }} /></div>}
    </a>
  )
}

export default function LocalAiKeeper() {
  const { user } = useAuth()
  const uid = user?.id
  useEffect(() => { void pingInstall() }, []) // compteur d'installations de l'APK (anonyme, une fois par jour)
  useEffect(() => {
    if (!uid || !isLocalAiSupported() || !isModelInstalled(uid)) return
    const sync = () => {
      if (navigator.onLine) void renewLocalAi(uid)
      else if (localAiGate(uid).ok) void loadLocalModel(uid).catch(() => { /* le chat réessaiera à la première question */ })
    }
    sync()
    window.addEventListener('online', sync)
    window.addEventListener('offline', sync)
    return () => { window.removeEventListener('online', sync); window.removeEventListener('offline', sync) }
  }, [uid])
  return uid && isLocalAiSupported() ? <InstallBanner uid={uid} /> : null
}
