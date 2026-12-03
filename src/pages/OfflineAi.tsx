// Écran « IA hors ligne » (APK Android seulement) : information, confirmation, téléchargement en un bouton, état.
// Sur le site web et sur iPhone, l'écran explique simplement que la fonction est réservée à l'application Android.
import { useEffect, useState, useSyncExternalStore } from 'react'
import { Link } from 'react-router-dom'
import { ErrorBox, Icon, PageHead, PillButton, Spinner } from '../components/ui'
import { useAuth } from '../lib/auth'
import {
  CONSENT_VERSION, MODEL, OFFLINE_DAYS, checkPremium, clearInstallError, getInstall, hasConsent, isLocalAiSupported, isModelInstalled,
  loadLocalModel, localAiGate, networkKind, removeLocalModel, renewLocalAi, saveConsent, startInstall, subscribeInstall, type Net
} from '../lib/localai'

type Phase = 'idle' | 'checking' | 'downloading' | 'loading' | 'removing'

/** Les points que l'étudiant doit lire et confirmer avant tout téléchargement. */
const POINTS: { title: string; text: string }[] = [
  { title: 'Téléchargement', text: `Le modèle pèse environ ${MODEL.label}. Attends une connexion Wi-Fi. Avec tes données mobiles, ne continue que si tu es sûr d’en avoir assez.` },
  { title: `${OFFLINE_DAYS} jours sans connexion au maximum`, text: `L’IA hors ligne marche ${OFFLINE_DAYS} jours de suite sans internet. Passé ce délai, reconnecte-toi une fois : le délai repart à zéro à chaque reconnexion. L’appli affiche les jours restants.` },
  { title: 'Ce qu’elle sait faire', text: 'Répondre à tes questions, expliquer, reformuler et te faire réviser, à partir de tes notes.' },
  { title: 'Ce qu’elle ne sait pas faire', text: 'Les tâches lourdes (TP, longs résumés), lire des photos ou de l’audio, et connaître une note que tu n’as jamais ouverte. Ces tâches demandent internet.' },
  { title: 'Sur quoi elle répond', text: 'Uniquement sur tes notes déjà ouvertes au moins une fois avec internet. Une note ajoutée ou modifiée ailleurs n’y sera qu’après une reconnexion. Si la réponse n’est pas dans tes notes, elle répond quand même et te le dit.' },
  { title: 'Elle peut se tromper', text: 'C’est un petit modèle : il peut mal formuler ou se tromper. Vérifie avant d’apprendre ou de rendre un travail.' },
  { title: 'Ton téléphone', text: `Il faut environ ${MODEL.freeNeeded} d’espace libre et Android 7 minimum. La première mise en route prend environ 30 secondes. La batterie peut chauffer et se vider plus vite.` },
  { title: 'Gestion et abonnement', text: 'Tu peux supprimer le modèle à tout moment pour libérer la place. Il faut un abonnement Premium actif : s’il se termine, ou si Memoa coupe temporairement l’accès, l’IA du téléphone cesse de répondre.' },
  { title: 'Vie privée', text: 'Tes questions posées hors ligne restent sur ton téléphone. Memoa ne les voit pas.' }
]

export default function OfflineAi() {
  const { user } = useAuth()
  const uid = user?.id ?? ''
  const [tick, setTick] = useState(0) // relit l'état du téléphone après chaque action
  const [phase, setPhase] = useState<Phase>('idle')
  const dl = useSyncExternalStore(subscribeInstall, getInstall) // téléchargement en tâche de fond : il continue même si on quitte cet écran
  const [error, setError] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [agree, setAgree] = useState(false)
  const [dataOk, setDataOk] = useState(false)
  const [net, setNet] = useState<Net>('unknown')
  const [premium, setPremium] = useState<boolean | null | undefined>(undefined) // undefined = pas encore vérifié
  const [confirmDel, setConfirmDel] = useState(false)

  const mine = dl.uid === uid
  const running = mine && (dl.phase === 'downloading' || dl.phase === 'loading')
  const shownError = error ?? (mine && dl.phase === 'error' ? dl.error : null)
  const shownNote = note ?? (mine && dl.phase === 'done' ? 'Prête ! Pose tes questions dans le chat : sans internet, Memo utilisera automatiquement l’IA de ton téléphone.' : null)
  const supported = isLocalAiSupported()
  const installed = !!uid && isModelInstalled(uid)
  const consented = !!uid && hasConsent(uid)
  void tick

  useEffect(() => {
    if (!supported || !uid) return
    let alive = true
    void networkKind().then((n) => { if (alive) setNet(n) })
    void checkPremium(uid).then((p) => { if (alive) setPremium(p) })
    // Avec internet, on renouvelle la marge hors ligne dès l'ouverture de l'écran.
    void renewLocalAi(uid).then(() => { if (alive) setTick((t) => t + 1) })
    return () => { alive = false }
  }, [supported, uid])

  if (!supported) {
    return (
      <main className="page" style={{ gap: 18 }}>
        <PageHead to="/parametres" title="IA hors ligne" />
        <div className="notice" role="status">
          L’IA hors ligne n’existe que dans l’application Android de Memoa. Sur le site et sur iPhone, Memo répond avec internet comme d’habitude.
        </div>
      </main>
    )
  }

  // Installation en cours (elle continue même si l'étudiant quitte cet écran ou l'appli un moment).
  if (running) {
    return (
      <main className="page" style={{ gap: 18 }}>
        <PageHead to="/parametres" title="IA hors ligne" />
        {dl.phase === 'downloading' ? (
          <div role="status" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <strong>Téléchargement en cours : {dl.pct} %{dl.attempt > 1 ? ` (essai ${dl.attempt} sur 3)` : ''}</strong>
            <div className="bar" aria-hidden="true"><i style={{ width: dl.pct + '%' }} /></div>
            <span style={{ color: 'var(--text-2)', fontSize: 14, lineHeight: 1.45 }}>
              Tu peux quitter cet écran et continuer à utiliser Memoa : le téléchargement continue et un bandeau affiche l’avancement. Reste en Wi-Fi et garde l’application ouverte ; l’écran reste allumé tant que tu es dessus. Si la connexion coupe, Memoa réessaie tout seul (3 essais).
            </span>
          </div>
        ) : (
          <Spinner label="Mise en route de l’IA du téléphone (environ 30 secondes)…" />
        )}
      </main>
    )
  }

  // Pas de droit (ni Premium, ni essai si autorisé) et rien d'installé : la carte Premium remplace l'écran d'information.
  if (!installed && premium === false) {
    return (
      <main className="page" style={{ gap: 18 }}>
        <PageHead to="/parametres" title="IA hors ligne" />
        <section className="me-premium" aria-label="Premium">
          <span className="me-premium-pill">PREMIUM</span>
          <strong>Vous devez d’abord passer en Premium</strong>
          <span className="sub">L’IA hors ligne garde Memo avec toi même sans internet. Elle est réservée aux abonnés Premium.</span>
          <Link to="/premium" className="pill-btn sm gold-btn">Passer à Premium</Link>
        </section>
      </main>
    )
  }
  if (!installed && premium === undefined) {
    return (
      <main className="page" style={{ gap: 18 }}>
        <PageHead to="/parametres" title="IA hors ligne" />
        <Spinner label="Vérification de ton abonnement…" />
      </main>
    )
  }

  const mobile = net === 'cellular' || net === 'unknown'
  const busy = phase !== 'idle'
  const gate = uid ? localAiGate(uid) : { ok: false, installed: false }

  async function install() {
    if (!uid || busy) return
    setError(null); setNote(null)
    setPhase('checking')
    try {
      const n = await networkKind()
      setNet(n)
      if (n === 'none') throw new Error('Il faut internet pour télécharger l’IA. Connecte-toi (de préférence en Wi-Fi) puis réessaie.')
      if (n !== 'wifi' && !dataOk) throw new Error('Tu n’es pas en Wi-Fi. Coche la case sur les données mobiles si tu es sûr d’en avoir assez, ou connecte-toi en Wi-Fi.')
      const p = await checkPremium(uid)
      setPremium(p)
      if (p === null) throw new Error('Impossible de vérifier ton abonnement pour le moment. Réessaie dans un instant.')
      if (!p) throw new Error('L’IA hors ligne est réservée aux abonnés Premium.')
      saveConsent(uid)
      clearInstallError()
      void startInstall(uid) // continue en tâche de fond ; l'écran suit l'avancement
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : 'Le téléchargement n’a pas abouti. Réessaie, de préférence en Wi-Fi.')
    } finally {
      setPhase('idle')
      setTick((t) => t + 1)
    }
  }

  // Le modèle est déjà là mais l'étudiant doit confirmer de nouveau (le texte d'information a changé).
  function confirmAgain() {
    if (!uid || !agree) return
    saveConsent(uid)
    setError(null)
    setTick((t) => t + 1)
  }

  async function prepare() {
    if (!uid || busy) return
    setError(null); setNote(null)
    setPhase('loading')
    try {
      await loadLocalModel(uid)
      setNote('Prête ! L’IA du téléphone est chargée.')
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : 'Le chargement n’a pas abouti. Réessaie.')
    } finally { setPhase('idle'); setTick((t) => t + 1) }
  }

  async function renew() {
    if (!uid || busy) return
    setError(null); setNote(null)
    setPhase('checking')
    try {
      const r = await renewLocalAi(uid)
      if (r === null) setError('Impossible de vérifier pour le moment. Connecte-toi à internet puis réessaie.')
      else if (r === false) setError(localAiGate(uid).reason ?? 'Ton abonnement Premium n’est pas actif : l’IA hors ligne est bloquée. Recharge pour la retrouver.')
      else setNote('C’est réactivé : tu peux de nouveau utiliser l’IA hors ligne.')
    } finally { setPhase('idle'); setTick((t) => t + 1) }
  }

  async function remove() {
    if (!uid || busy) return
    setError(null); setNote(null)
    setPhase('removing')
    try {
      const ok = await removeLocalModel(uid)
      if (ok) setNote('Le modèle est supprimé : la place est libérée.')
      else setError('Impossible de supprimer le fichier. Réessaie, ou vide l’espace de stockage de Memoa dans les réglages d’Android.')
    } finally { setPhase('idle'); setConfirmDel(false); setTick((t) => t + 1) }
  }

  /* ---------------- Modèle installé ---------------- */
  if (installed && consented) {
    return (
      <main className="page" style={{ gap: 18 }}>
        <PageHead to="/parametres" title="IA hors ligne" />
        {gate.ok ? (
          <section className="notice" role="status" style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
            <Icon name="check" size={20} stroke={2.4} />
            <span><strong>Prête.</strong> Sans internet, Memo répond avec l’IA de ton téléphone, à partir de tes notes déjà ouvertes. Il te reste {gate.daysLeft} jour{(gate.daysLeft ?? 1) > 1 ? 's' : ''} hors ligne (le délai repart à zéro dès que tu te reconnectes).</span>
          </section>
        ) : (
          <section className="notice" role="alert">{gate.reason ?? 'L’IA hors ligne n’est pas disponible pour le moment.'}</section>
        )}
        {phase === 'loading' && <Spinner label="Mise en route de l’IA du téléphone (environ 30 secondes)…" />}
        {phase === 'checking' && <Spinner label="Vérification…" />}
        <ErrorBox message={shownError} />
        {shownNote && <div className="notice" role="status">{shownNote}</div>}

        {!gate.ok && net !== 'none' && (
          <PillButton onClick={() => void renew()} disabled={busy}>Me reconnecter et réactiver</PillButton>
        )}
        {gate.ok && <PillButton variant="outline" onClick={() => void prepare()} disabled={busy}>Préparer l’IA maintenant</PillButton>}

        {!confirmDel ? (
          <PillButton variant="outline" onClick={() => setConfirmDel(true)} disabled={busy}>Supprimer le modèle de mon téléphone</PillButton>
        ) : (
          <div className="notice" role="alert" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <span>Supprimer le modèle libère environ {MODEL.label}. Pour réutiliser l’IA hors ligne, il faudra le télécharger de nouveau.</span>
            <div style={{ display: 'flex', gap: 10 }}>
              <PillButton variant="outline" onClick={() => setConfirmDel(false)}>Annuler</PillButton>
              <PillButton onClick={() => void remove()} disabled={busy}>Oui, supprimer</PillButton>
            </div>
          </div>
        )}
      </main>
    )
  }

  /* ---------------- Information + confirmation (puis téléchargement) ---------------- */
  const needDownload = !installed
  return (
    <main className="page" style={{ gap: 18 }}>
      <PageHead to="/parametres" title="IA hors ligne" />
      <p style={{ margin: 0, color: 'var(--text-2)' }}>
        Garde Memo avec toi même sans internet : un petit modèle d’IA est installé dans ton téléphone. Avant de commencer, lis ces points.
      </p>

      <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 12 }}>
        {POINTS.map((p) => (
          <li key={p.title} style={{ background: 'var(--surface)', border: '1px solid var(--line)', borderRadius: 14, padding: '12px 14px' }}>
            <strong style={{ display: 'block', marginBottom: 2 }}>{p.title}</strong>
            <span style={{ color: 'var(--text-2)', fontSize: 14, lineHeight: 1.45 }}>{p.text}</span>
          </li>
        ))}
      </ul>

      <label className="blk-check" style={{ alignItems: 'flex-start' }}>
        <input type="checkbox" checked={agree} onChange={(e) => setAgree(e.target.checked)} disabled={busy} />
        J’ai lu et compris ces points{needDownload ? ` et je veux télécharger l’IA hors ligne (${MODEL.label}).` : '.'}
      </label>
      {needDownload && mobile && (
        <label className="blk-check" style={{ alignItems: 'flex-start' }}>
          <input type="checkbox" checked={dataOk} onChange={(e) => setDataOk(e.target.checked)} disabled={busy} />
          {net === 'unknown' ? 'Je ne suis peut-être pas en Wi-Fi' : 'Je suis sur mes données mobiles'} : je suis sûr d’avoir assez de données pour télécharger {MODEL.label}.
        </label>
      )}

      {phase === 'checking' && <Spinner label="Vérification de ta connexion et de ton abonnement…" />}
      {phase === 'loading' && <Spinner label="Mise en route de l’IA du téléphone (environ 30 secondes)…" />}
      <ErrorBox message={shownError} />
      {shownNote && <div className="notice" role="status">{shownNote}</div>}

      {needDownload ? (
        <PillButton size="lg" onClick={() => void install()} disabled={!agree || busy || (mobile && !dataOk)}>
          {shownError ? 'Réessayer' : `Télécharger l’IA hors ligne (${MODEL.label})`}
        </PillButton>
      ) : (
        <PillButton size="lg" onClick={confirmAgain} disabled={!agree || busy}>Confirmer</PillButton>
      )}
      <span style={{ fontSize: 12, color: 'var(--text-3)' }}>Texte d’information version {CONSENT_VERSION}. Ta confirmation est gardée sur ce téléphone avec sa date.</span>
    </main>
  )
}
