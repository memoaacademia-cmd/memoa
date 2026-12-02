// Garde l'IA hors ligne à jour en arrière-plan (APK Android seulement ; sur le site web ce composant ne fait rien).
//  - Avec internet : renouvelle la marge de 4 jours (si l'abonnement est actif).
//  - Sans internet, si l'IA est prête : charge le modèle à l'avance (environ 30 s) pour que la première réponse soit rapide.
import { useEffect } from 'react'
import { useAuth } from '../lib/auth'
import { isLocalAiSupported, isModelInstalled, loadLocalModel, localAiGate, renewLocalAi } from '../lib/localai'

export default function LocalAiKeeper() {
  const { user } = useAuth()
  const uid = user?.id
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
  return null
}
