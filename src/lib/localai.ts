// IA hors ligne (APK Android seulement) : un petit modèle tourne DANS le téléphone, sans connexion.
// Sur le site web et sur iPhone, rien de ce fichier ne s'active : isLocalAiSupported() est faux.
//
// Le droit d'utiliser l'IA hors ligne est un JETON SIGNÉ par le serveur (fonction Supabase, valable 4 jours, renouvelé à chaque reconnexion).
// Le téléphone vérifie la signature avec une clé publique : il ne peut ni fabriquer le droit, ni rallonger la marge.
// Le serveur refuse le jeton si l'interrupteur général est coupé, si le compte est coupé, ou si l'abonnement Premium est terminé.
// Limites connues (à faire auditer avant le lancement) : hors ligne, l'heure du téléphone n'est pas fiable ; une coupure ne s'applique
// qu'à la prochaine reconnexion ; Play Integrity n'est pas encore en place.
import { Capacitor, registerPlugin } from '@capacitor/core'
import { getSubscription } from './api'
import { OFFLINE_AI_FOR_TRIAL } from './features'
import { TRIAL_DAYS, compute as computePlan } from './plan'
import { toAiText } from './blocks'
import { isOnline } from './online'
import { isActive } from './subscription'
import { supabase } from './supabase'
import { getInstallId } from './installs'
import type { Note } from './types'

/* ----------------------------- Réglages ----------------------------- */

/** Le modèle. Pour l'instant hébergé sur le dépôt Hugging Face de test d'Alexandre (à remplacer par un dépôt stable et un manifeste). */
export const MODEL = {
  file: 'gemma3-1b-it-int4.task',
  url: 'https://huggingface.co/itsalex17/memoa-llm-test/resolve/main/gemma3-1b-it-int4.task',
  bytes: 554_661_243,
  label: '555 Mo',
  freeNeeded: '1,5 Go'
}
/** Taille minimale acceptée : 99,9 % de la taille attendue. Un fichier coupé est toujours plus petit ; la marge évite de refuser un bon fichier pour quelques octets. */
const MIN_BYTES = Math.floor(MODEL.bytes * 0.999)
/** Nombre de jours d'utilisation hors ligne d'affilée. Renouvelé à chaque reconnexion. */
export const OFFLINE_DAYS = 4
/** À augmenter si le texte de l'écran d'information change : l'étudiant doit alors confirmer de nouveau. */
export const CONSENT_VERSION = '1'

const DAY = 86_400_000
const KEY = 'memoa-localai'
/** Nom (adresse) de la fonction serveur qui donne le jeton. */
const TOKEN_FN = 'dynamic-processor'
/** Clé PUBLIQUE de vérification des jetons (ECDSA P-256, format SPKI en base64). Elle peut rester dans le dépôt : la clé secrète vit uniquement dans Supabase. */
const TOKEN_PUBLIC_KEY = 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEkVFz0KJSef1WJfXWnZrl/AgYjLOmLq3iREJszkj95mvbNnLJz4RQNzdY/yF+EK+29SK1erWZscIupIckg3P1ZA=='
const MAX_CONTEXT = 1500 // caractères de notes donnés au modèle (son contexte est court)
const ANSWER_TIMEOUT = 120_000 // attente du premier mot
const IDLE_END = 8_000 // le plugin n'envoie pas toujours « aiFinished » : réponse finie si plus aucun texte pendant 8 s
const MAX_TOTAL = 240_000 // durée maximale d'une réponse

/* ----------------------------- Plugin natif ----------------------------- */

interface LlmPlugin {
  getReadiness(): Promise<{ readiness: string }>
  setModel(o: { path: string; modelType?: string; maxTokens?: number; topk?: number; temperature?: number }): Promise<void>
  downloadModel(o: { url: string; filename?: string }): Promise<{ path: string }>
  createChat(): Promise<{ id?: string; chatId?: string }>
  sendMessage(o: { chatId: string; message: string }): Promise<unknown>
  addListener(event: string, cb: (e: { text?: string; progress?: number }) => void): Promise<{ remove: () => unknown }>
}
interface NetworkPlugin { getStatus(): Promise<{ connected: boolean; connectionType?: string }> }
interface FsPlugin {
  deleteFile(o: { path: string; directory?: string }): Promise<void>
  stat(o: { path: string; directory?: string }): Promise<{ size: number; uri?: string }>
}

/** Vrai seulement dans l'APK Android. */
export function isLocalAiSupported(): boolean {
  try { return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android' } catch { return false }
}

const cache: Record<string, unknown> = {}
// IMPORTANT : ne jamais « await » ni renvoyer d'une fonction async l'objet d'un plugin Capacitor : l'attente ne finirait jamais.
function plugin<T>(name: string): T | null {
  if (!isLocalAiSupported()) return null
  if (!(name in cache)) { try { cache[name] = registerPlugin<T>(name) } catch { cache[name] = null } }
  return (cache[name] as T | null) ?? null
}
const llm = () => plugin<LlmPlugin>('CapgoLLM')

/* ----------------------------- État sur le téléphone ----------------------------- */

interface Saved {
  u: string
  consent?: { v: string; at: number }
  model?: { path: string; at: number }
  /** Jeton signé par le serveur (voir verifyToken). Sa signature est revérifiée à chaque démarrage : modifier ce texte l'invalide. */
  token?: string
  /** Dernier refus du serveur (information d'affichage seulement : le droit lui-même ne dépend que du jeton). */
  denied?: { why: 'global' | 'user' | 'premium'; message: string | null; at: number }
  /** Heure la plus récente vue : sert à repérer une horloge reculée. */
  maxSeen?: number
}
function read(uid: string): Saved {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) || 'null') as Saved | null
    if (s && s.u === uid) return s
  } catch { /* données illisibles : on repart de zéro */ }
  return { u: uid }
}
function write(s: Saved) { try { localStorage.setItem(KEY, JSON.stringify(s)) } catch { /* stockage plein */ } }

export const hasConsent = (uid: string) => read(uid).consent?.v === CONSENT_VERSION
export function saveConsent(uid: string) { const s = read(uid); s.consent = { v: CONSENT_VERSION, at: Date.now() }; write(s) }
export const isModelInstalled = (uid: string) => !!read(uid).model?.path

/* ----------------------------- Droit d'utiliser l'IA hors ligne ----------------------------- */

interface Claims { uid: string; iat: number; exp: number; subExp: string }
/** Jetons dont la signature a été vérifiée, EN MÉMOIRE seulement (jamais relus depuis le stockage sans vérification). null = pas de droit valide. */
const verified: Record<string, Claims | null> = {}

function unb64(s: string): ArrayBuffer {
  const t = s.replace(/-/g, '+').replace(/_/g, '/')
  const bin = atob(t + '='.repeat((4 - (t.length % 4)) % 4))
  const buf = new ArrayBuffer(bin.length)
  const out = new Uint8Array(buf)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return buf
}

/** Vérifie la signature du serveur et que le jeton est bien celui de cet étudiant. Renvoie ses données, ou null. */
async function verifyToken(token: string, uid: string): Promise<Claims | null> {
  try {
    const subtle = globalThis.crypto?.subtle
    if (!subtle) return null
    const parts = token.split('.')
    if (parts.length !== 2 || !parts[0] || !parts[1]) return null
    const key = await subtle.importKey('spki', unb64(TOKEN_PUBLIC_KEY), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
    const ok = await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, unb64(parts[1]), new TextEncoder().encode(parts[0]))
    if (!ok) return null
    const c = JSON.parse(new TextDecoder().decode(unb64(parts[0])))
    if (!c || c.v !== 1 || c.uid !== uid || typeof c.iat !== 'number' || typeof c.exp !== 'number' || typeof c.subExp !== 'string') return null
    return { uid: c.uid, iat: c.iat, exp: c.exp, subExp: c.subExp }
  } catch { return null }
}

/** Relit le jeton enregistré et revérifie sa signature (fonctionne sans internet). À appeler au démarrage. */
export async function restoreLocalAi(uid: string): Promise<void> {
  const tok = read(uid).token
  verified[uid] = tok ? await verifyToken(tok, uid) : null
}

export interface Gate { ok: boolean; installed: boolean; reason?: string; daysLeft?: number }

/** Peut-on utiliser l'IA hors ligne maintenant ? Contrôle fait sur le téléphone, sans réseau. */
export function localAiGate(uid: string): Gate {
  const s = read(uid)
  const installed = !!s.model?.path
  if (!isLocalAiSupported() || !installed) return { ok: false, installed }
  const now = Date.now()
  if (s.maxSeen && now < s.maxSeen - 10 * 60_000) return { ok: false, installed, reason: 'L’heure de ton téléphone semble avoir été reculée. Reconnecte-toi à internet pour continuer.' }
  s.maxSeen = Math.max(s.maxSeen ?? 0, now)
  write(s)
  if (!hasConsent(uid)) return { ok: false, installed, reason: 'Ouvre « IA hors ligne » dans ton profil pour accepter les conditions.' }
  const d = s.denied
  if (d && (d.why === 'global' || d.why === 'user')) return { ok: false, installed, reason: 'L’IA hors ligne est momentanément indisponible.' + (d.message ? ' ' + d.message : '') }
  if (!(uid in verified)) { void restoreLocalAi(uid); return { ok: false, installed, reason: 'Vérification de ton droit en cours… Réessaie dans un instant.' } }
  const c = verified[uid]
  if (!c) {
    if (d?.why === 'premium') return { ok: false, installed, reason: 'Ton abonnement Premium est terminé : l’IA hors ligne est bloquée. Recharge pour la retrouver.' }
    return { ok: false, installed, reason: 'Reconnecte-toi à internet une fois pour réactiver l’IA hors ligne.' }
  }
  if (now < c.iat - 10 * 60_000) return { ok: false, installed, reason: 'L’heure de ton téléphone semble avoir été reculée. Reconnecte-toi à internet pour continuer.' }
  if (now > c.exp || now - c.iat > OFFLINE_DAYS * DAY) return { ok: false, installed, reason: `Tu es hors ligne depuis plus de ${OFFLINE_DAYS} jours. Reconnecte-toi à internet pour réactiver l’IA hors ligne.` }
  if (!isActive(c.subExp, now)) return { ok: false, installed, reason: 'Ton abonnement Premium est terminé : l’IA hors ligne est bloquée. Recharge pour la retrouver.' }
  return { ok: true, installed, daysLeft: Math.max(1, Math.ceil((c.exp - now) / DAY)) }
}

/** Droit d'utiliser l'IA hors ligne, vérifié avec le serveur. Renvoie la date de fin du droit (abonnement Premium actif, ou essai gratuit si
 *  OFFLINE_AI_FOR_TRIAL est allumé dans features.ts), ou null s'il n'y a pas de droit. Lève une erreur si on ne peut pas vérifier. */
async function accessUntil(uid: string): Promise<string | null> {
  const sub = await getSubscription(uid)
  if (sub && isActive(sub.expires_at)) return sub.expires_at
  if (OFFLINE_AI_FOR_TRIAL) {
    const p = await computePlan(uid)
    if (p.state === 'trial') return p.trial?.started && p.trial.endsAt ? p.trial.endsAt : new Date(Date.now() + TRIAL_DAYS * DAY).toISOString()
  }
  return null
}

/** À appeler à l'ouverture de l'appli et quand le téléphone a du réseau : revérifie le jeton enregistré (même hors ligne), puis, avec internet,
 *  demande au serveur un jeton neuf de 4 jours. Retourne true (droit renouvelé), false (le serveur refuse : voir « denied »), ou null (impossible à vérifier). */
export async function renewLocalAi(uid: string): Promise<boolean | null> {
  if (!isLocalAiSupported()) return null
  if (!read(uid).model?.path) return null // rien d'installé : pas de requête inutile
  await restoreLocalAi(uid)
  if (!isOnline() || !supabase) return null
  try {
    const { data, error } = await supabase.functions.invoke(TOKEN_FN, { body: usageBody(uid) })
    if (error || !data) return null
    const cur = read(uid)
    if (data.allowed === true && typeof data.token === 'string') {
      const c = await verifyToken(data.token, uid)
      if (!c) return null
      cur.token = data.token
      delete cur.denied
      cur.maxSeen = Math.max(cur.maxSeen ?? 0, Date.now())
      write(cur)
      verified[uid] = c
      return true
    }
    if (data.allowed === false) {
      const why = data.reason === 'global' || data.reason === 'user' ? data.reason : 'premium'
      delete cur.token
      cur.denied = { why, message: typeof data.message === 'string' ? data.message.slice(0, 200) : null, at: Date.now() }
      write(cur)
      verified[uid] = null
      return false
    }
    return null
  } catch { return null }
}

/** A-t-il le droit (Premium, ou essai si autorisé) ? Vérifié avec le serveur, avant le téléchargement. null = impossible à vérifier. */
export async function checkPremium(uid: string): Promise<boolean | null> {
  if (!isOnline()) return null
  try { return !!(await accessUntil(uid)) } catch { return null }
}

/* ----------------------------- Connexion ----------------------------- */

export type Net = 'wifi' | 'cellular' | 'none' | 'unknown'
export async function networkKind(): Promise<Net> {
  const n = plugin<NetworkPlugin>('Network')
  if (!n) return isOnline() ? 'unknown' : 'none'
  try {
    const st = await n.getStatus()
    if (!st.connected) return 'none'
    return st.connectionType === 'wifi' ? 'wifi' : st.connectionType === 'cellular' ? 'cellular' : 'unknown'
  } catch { return isOnline() ? 'unknown' : 'none' }
}

/* ----------------------------- Téléchargement et chargement du modèle ----------------------------- */

let loadedPath = ''
let loading: Promise<void> | null = null

/** Explique la cause précise d'un échec de téléchargement : cause probable en français + message brut du téléphone + pourcentage atteint. */
function explainDownloadError(e: unknown, pct: number): Error {
  const raw = (e instanceof Error ? e.message : typeof e === 'string' ? e : (() => { try { return JSON.stringify(e) } catch { return '' } })()) || 'aucun détail'
  const low = raw.toLowerCase()
  let cause = 'Cause inconnue.'
  if (/enospc|no space|space|storage|insufficient|full/.test(low)) cause = 'Pas assez de place libre sur le téléphone (il faut environ ' + MODEL.freeNeeded + ').'
  else if (/unable to resolve|unknownhost|resolve host|dns/.test(low)) cause = 'Le téléphone ne trouve pas le serveur : connexion coupée ou instable.'
  else if (/timeout|timed out|sockettimeout/.test(low)) cause = 'La connexion est trop lente ou s’est figée.'
  else if (/connection reset|connection abort|broken pipe|unexpected end|eof|stream|software caused/.test(low)) cause = 'La connexion a été interrompue en plein téléchargement (Wi-Fi instable, écran éteint ou appli mise en arrière-plan).'
  else if (/\b(403|401)\b|forbidden|unauthorized/.test(low)) cause = 'Le serveur du modèle refuse l’accès (403/401) : l’adresse temporaire a expiré ou ton droit n’est plus valide.'
  else if (/\b404\b|not found/.test(low)) cause = 'Le fichier du modèle est introuvable sur le serveur (404).'
  else if (/\b(429|5\d\d)\b|too many|unavailable/.test(low)) cause = 'Le serveur du modèle est surchargé ou en panne : réessaie plus tard.'
  else if (/ssl|certificate|handshake|cleartext/.test(low)) cause = 'Problème de connexion sécurisée (réseau filtré ou date du téléphone fausse).'
  else if (/permission|denied|eacces|exists|already/.test(low)) cause = 'Le téléphone refuse d’écrire le fichier (fichier déjà présent ou accès refusé).'
  return new Error(`Téléchargement arrêté à ${pct} %. ${cause} Détail technique : ${raw}`)
}

// ---- Suivi d'abus : on compte SEULEMENT le nombre de questions du jour (jamais leur texte), envoyé au serveur avec l'identifiant anonyme de l'appareil. ----
const USAGE_KEY = 'memoa-localai-usage'
const dayKey = () => new Date().toISOString().slice(0, 10)
function usageToday(uid: string): number {
  try {
    const r = JSON.parse(localStorage.getItem(`${USAGE_KEY}:${uid}`) || 'null')
    return r && r.day === dayKey() && Number.isFinite(r.n) ? r.n : 0
  } catch { return 0 }
}
function countQuestion(uid: string) {
  try { localStorage.setItem(`${USAGE_KEY}:${uid}`, JSON.stringify({ day: dayKey(), n: usageToday(uid) + 1 })) } catch { /* rien */ }
}
/** Corps ajouté aux demandes au serveur : { installId, day, questions }, ou rien si l'identifiant est indisponible. */
function usageBody(uid: string): Record<string, unknown> {
  const installId = getInstallId()
  return installId ? { installId, day: dayKey(), questions: usageToday(uid) } : {}
}

/** Demande au serveur une adresse de téléchargement TEMPORAIRE du modèle (le serveur détient la clé du dépôt, jamais le téléphone).
 *  null = pas d'adresse : on retombe sur l'adresse publique (qui ne marche que tant que le dépôt est public). */
async function temporaryModelUrl(uid: string): Promise<string | null> {
  if (!supabase || !isOnline()) return null
  try {
    const { data, error } = await supabase.functions.invoke(TOKEN_FN, { body: { want: 'download', ...usageBody(uid) } })
    if (error || !data || data.allowed !== true) return null
    const u = data.downloadUrl
    return typeof u === 'string' && u.startsWith('https://') ? u : null
  } catch { return null }
}

/** Télécharge le modèle (une seule fois). onProgress reçoit un pourcentage de 0 à 100. */
export async function downloadLocalModel(uid: string, onProgress: (pct: number) => void): Promise<void> {
  const p = llm()
  if (!p) throw new Error('L’IA hors ligne n’est disponible que dans l’application Android.')
  let handle: { remove: () => unknown } | null = null
  let last = 0
  try {
    handle = await p.addListener('downloadProgress', (e) => { if (typeof e.progress === 'number') { last = Math.max(0, Math.min(100, Math.round(e.progress))); onProgress(last) } })
    let r: { path: string }
    try { r = await p.downloadModel({ url: (await temporaryModelUrl(uid)) ?? MODEL.url, filename: MODEL.file }) } catch (e) { throw explainDownloadError(e, last) }
    if (!r || typeof r.path !== 'string' || !r.path) throw new Error('Le téléchargement n’a pas donné de fichier.')
    // Contrôle de la taille du fichier quand c'est possible (le plugin n'offre pas de contrôle d'empreinte).
    const fs = plugin<FsPlugin>('Filesystem')
    if (fs) {
      try {
        const st = await fs.stat({ path: r.path.startsWith('file://') ? r.path : 'file://' + r.path })
        if (typeof st.size === 'number' && st.size < MIN_BYTES) throw new Error('INCOMPLET')
      } catch (e) {
        if (e instanceof Error && e.message === 'INCOMPLET') throw new Error('Le téléchargement est incomplet. Réessaie, de préférence en Wi-Fi.')
        /* contrôle impossible sur ce téléphone : on fait confiance au téléchargement */
      }
    }
    const s = read(uid)
    s.model = { path: r.path, at: Date.now() }
    write(s)
    loadedPath = ''
  } finally {
    try { await handle?.remove() } catch { /* rien */ }
  }
}

/* ----- Installation en tâche de fond (elle continue si l'étudiant quitte la page) ----- */

export interface Install { uid: string; phase: 'idle' | 'downloading' | 'loading' | 'done' | 'error'; pct: number; attempt: number; error: string | null }
let inst: Install = { uid: '', phase: 'idle', pct: 0, attempt: 0, error: null }
let job: Promise<void> | null = null
const watchers = new Set<() => void>()
function setInst(p: Partial<Install>) { inst = { ...inst, ...p }; watchers.forEach((f) => f()) }
/** Pour que l'écran (et le bandeau) affichent l'avancement : compatible avec useSyncExternalStore. */
export const getInstall = (): Install => inst
export function subscribeInstall(f: () => void): () => void { watchers.add(f); return () => { watchers.delete(f) } }
export function clearInstallError() { if (inst.phase === 'error' || inst.phase === 'done') setInst({ phase: 'idle', error: null, pct: 0, attempt: 0 }) }

/** Un modèle complet est déjà sur le téléphone (téléchargement fini mais non enregistré, ou ancien test) : on l'enregistre au lieu de le retélécharger. */
async function adoptExisting(uid: string): Promise<boolean> {
  const fs = plugin<FsPlugin>('Filesystem')
  if (!fs) return false
  try {
    const st = await fs.stat({ path: MODEL.file, directory: 'DATA' })
    if (typeof st.size !== 'number' || st.size < MIN_BYTES) return false
    const uri = typeof st.uri === 'string' && st.uri ? st.uri : ''
    const path = uri ? uri.replace(/^file:\/\//, '') : ''
    if (!path) return false
    const s = read(uid)
    s.model = { path, at: Date.now() }
    write(s)
    loadedPath = ''
    return true
  } catch { return false }
}

const MAX_ATTEMPTS = 3
const NO_RETRY = /Pas assez de place|introuvable sur le serveur/

/** Garde l'écran allumé pendant le téléchargement (Android coupe sinon la connexion). Sans effet si le téléphone ne le permet pas. */
function keepAwake(): () => void {
  let lock: { release: () => Promise<void> } | null = null
  let stopped = false
  const ask = async () => {
    try {
      const wl = (navigator as unknown as { wakeLock?: { request: (t: 'screen') => Promise<{ release: () => Promise<void> }> } }).wakeLock
      if (wl && !stopped) lock = await wl.request('screen')
    } catch { /* non disponible : on continue sans */ }
  }
  const onVisible = () => { if (document.visibilityState === 'visible') void ask() }
  void ask()
  document.addEventListener('visibilitychange', onVisible)
  return () => { stopped = true; document.removeEventListener('visibilitychange', onVisible); try { void lock?.release() } catch { /* rien */ } }
}

/** Efface un fichier resté à moitié après un échec, pour repartir proprement (au mieux : sans erreur si impossible). */
async function dropPartial(uid: string) {
  const fs = plugin<FsPlugin>('Filesystem')
  if (!fs || read(uid).model?.path) return
  try { await fs.deleteFile({ path: MODEL.file, directory: 'DATA' }) } catch { /* rien à effacer */ }
}

/** Télécharge puis charge le modèle, avec 3 essais automatiques. Ne s'arrête pas quand l'étudiant change de page : l'écran se contente d'afficher l'état. */
export function startInstall(uid: string): Promise<void> {
  if (job) return job
  setInst({ uid, phase: 'downloading', pct: 0, attempt: 1, error: null })
  const stopAwake = keepAwake()
  job = (async () => {
    try {
      let lastErr: Error | null = null
      for (let n = 1; n <= MAX_ATTEMPTS; n++) {
        setInst({ attempt: n, pct: 0, phase: 'downloading' })
        try {
          if (await adoptExisting(uid)) { lastErr = null; break }
          // Si le plugin reste bloqué à 100 % sans rendre la main, on vérifie le fichier nous-mêmes au bout de 45 s.
          let at100 = 0
          const dlp = downloadLocalModel(uid, (p) => { if (p >= 100 && !at100) at100 = Date.now(); setInst({ pct: p }) })
          dlp.catch(() => undefined)
          let poll = 0
          const watch = new Promise<void>((resolve) => {
            poll = window.setInterval(() => { if (at100 && Date.now() - at100 > 45_000) void adoptExisting(uid).then((ok) => { if (ok) resolve() }) }, 5000)
          })
          try { await Promise.race([dlp, watch]) } finally { window.clearInterval(poll) }
          lastErr = null; break
        } catch (e) {
          lastErr = e instanceof Error ? e : new Error('Le téléchargement n’a pas abouti.')
          await dropPartial(uid)
          if (NO_RETRY.test(lastErr.message) || n === MAX_ATTEMPTS) break
          await new Promise((r) => window.setTimeout(r, 3000))
        }
      }
      if (lastErr) throw lastErr
      const ok = await renewLocalAi(uid)
      if (ok === false) throw new Error('Ton abonnement Premium n’est pas actif : l’IA hors ligne ne peut pas être activée.')
      setInst({ phase: 'loading', pct: 100 })
      await loadLocalModel(uid)
      setInst({ phase: 'done', pct: 100, error: null })
    } catch (e) {
      setInst({ phase: 'error', error: e instanceof Error && e.message ? e.message : 'Le téléchargement n’a pas abouti. Réessaie, de préférence en Wi-Fi.' })
    } finally { stopAwake(); job = null }
  })()
  return job
}

/** Charge le modèle en mémoire (environ 20 à 30 secondes la première fois après le lancement de l'app). */
export function loadLocalModel(uid: string): Promise<void> {
  const p = llm()
  const path = read(uid).model?.path
  if (!p || !path) return Promise.reject(new Error('L’IA hors ligne n’est pas installée.'))
  if (loadedPath === path) return Promise.resolve()
  if (loading) return loading
  loading = (async () => {
    try {
      // Avant de charger : le fichier est-il complet ? (coupure de téléchargement, fichier abîmé ou remplacé)
      const fs = plugin<FsPlugin>('Filesystem')
      if (fs) {
        let size: number | null = null
        try { const st = await fs.stat({ path: path.startsWith('file://') ? path : 'file://' + path }); if (typeof st.size === 'number') size = st.size } catch { /* contrôle impossible : on tente le chargement */ }
        if (size !== null && size < MIN_BYTES) {
          await removeLocalModel(uid)
          throw new Error('Le fichier de l’IA hors ligne est incomplet ou abîmé. Retélécharge-le depuis l’écran « IA hors ligne ».')
        }
      }
      let timer = 0
      const tooLong = new Promise<never>((_, rej) => { timer = window.setTimeout(() => rej(new Error('Le chargement de l’IA hors ligne est trop long (plus de 3 minutes). Ferme complètement Memoa, rouvre-la et réessaie. Si cela continue, le téléphone manque peut-être de mémoire.')), 180_000) })
      try { await Promise.race([p.setModel({ path, modelType: 'task', maxTokens: 1024, topk: 40, temperature: 0.7 }), tooLong]) } finally { window.clearTimeout(timer) }
      loadedPath = path
    } finally { loading = null }
  })()
  return loading
}

/** Supprime le modèle du téléphone pour libérer la place. */
export async function removeLocalModel(uid: string): Promise<boolean> {
  const s = read(uid)
  const path = s.model?.path
  let deleted = false
  const fs = plugin<FsPlugin>('Filesystem')
  if (fs && path) {
    try { await fs.deleteFile({ path: path.startsWith('file://') ? path : 'file://' + path }); deleted = true } catch { deleted = false }
  }
  if (deleted || !path) { delete s.model; write(s); loadedPath = '' }
  return deleted || !path
}

/* ----------------------------- Notes du téléphone ----------------------------- */

const NOTES_PREFIX = 'memoa-offline:notes:' // copie locale des notes déjà ouvertes avec une connexion (voir api.ts)

function cachedNotes(courseId: string | null): { title: string; text: string }[] {
  const out: { title: string; text: string }[] = []
  const take = (raw: string | null) => {
    if (!raw) return
    try {
      for (const n of JSON.parse(raw) as Note[]) {
        const text = toAiText(n.content ?? '').trim()
        if (text) out.push({ title: n.title || 'Note', text })
      }
    } catch { /* copie illisible : ignorée */ }
  }
  try {
    if (courseId) take(localStorage.getItem(NOTES_PREFIX + courseId))
    else Object.keys(localStorage).filter((k) => k.startsWith(NOTES_PREFIX)).forEach((k) => take(localStorage.getItem(k)))
  } catch { /* stockage indisponible */ }
  return out
}

const STOP = new Set('les des une un la le de du et en au aux que qui quoi est sont ce ces cet cette dans pour par sur avec sans plus pas comment quel quelle quels quelles ou où donne moi mon ton ses mes tes fais peux peut etre être avoir fait'.split(' '))
const clean = (t: string) => t.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')

/** Retrouve les passages des notes qui ressemblent à la question (mots en commun). score = 0 : rien ne correspond. */
export function findPassages(question: string, notes: { title: string; text: string }[]): { text: string; score: number; titles: string[] } {
  const terms = [...new Set(clean(question).split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !STOP.has(w)))]
  const chunks: { title: string; text: string; score: number }[] = []
  for (const n of notes) {
    const paras = n.text.split(/\n{1,}/).map((x) => x.trim()).filter(Boolean)
    let buf = ''
    const flush = () => { if (buf) { chunks.push({ title: n.title, text: buf, score: 0 }); buf = '' } }
    for (const p of paras) { if ((buf + ' ' + p).length > 450) flush(); buf = buf ? buf + '\n' + p : p }
    flush()
  }
  for (const c of chunks) {
    const low = clean(c.title + ' ' + c.text)
    c.score = terms.reduce((a, t) => a + (low.includes(t) ? 1 : 0), 0)
  }
  const best = chunks.filter((c) => c.score > 0).sort((a, b) => b.score - a.score)
  const chosen = best.length ? best : []
  let text = ''
  const titles: string[] = []
  for (const c of chosen) {
    if ((text + c.text).length > MAX_CONTEXT) break
    text += (text ? '\n---\n' : '') + c.text
    if (!titles.includes(c.title)) titles.push(c.title)
  }
  return { text, score: chosen.length ? chosen[0].score : 0, titles }
}

/* ----------------------------- Poser une question ----------------------------- */

let listening: Promise<void> | null = null
let current: { buf: string; done: (t: string) => void; touch: () => void } | null = null
let queue: Promise<unknown> = Promise.resolve()

function ensureListeners(): Promise<void> {
  const p = llm()
  if (!p) return Promise.reject(new Error('L’IA hors ligne n’est pas disponible.'))
  if (!listening) {
    listening = (async () => {
      await p.addListener('textFromAi', (e) => { if (current && typeof e.text === 'string') { current.buf += e.text; current.touch() } })
      await p.addListener('aiFinished', () => { const c = current; if (c) { current = null; c.done(c.buf) } })
    })().catch((e) => { listening = null; throw e })
  }
  return listening
}

const OUTSIDE = 'Hors de tes notes : '
const FREE_HINT = '\n\nChoisis un cours avec l’icône livre, en bas : je m’appuierai sur tes notes, je serai plus rapide et plus précis. On peut aussi continuer avec une révision de tes cours.'

/** Répond à une question avec le modèle du téléphone, à partir des notes déjà ouvertes. Une question à la fois. */
export function answerLocally(uid: string, question: string, courseId: string | null, attachment?: string): Promise<{ text: string; outside: boolean; truncated: boolean }> {
  const job = queue.then(async () => {
    const g = localAiGate(uid)
    if (!g.ok) throw new Error(g.reason || 'L’IA hors ligne n’est pas disponible.')
    const p = llm()
    if (!p) throw new Error('L’IA hors ligne n’est pas disponible.')
    countQuestion(uid)
    // Photo ou document joint (déjà lu sur le téléphone) : il sert de base à la réponse, à la place des notes. Le contexte du petit modèle est court.
    const att = attachment?.trim() || ''
    // Aucun cours choisi et rien de joint : discussion libre, sans fouiller les notes (le modèle répond plus vite et ne mélange pas les cours).
    const free = !att && !courseId
    const found = att ? { text: att.slice(0, MAX_CONTEXT), score: 1, titles: [] as string[] } : free ? { text: '', score: 0, titles: [] as string[] } : findPassages(question, cachedNotes(courseId))
    const truncated = att.length > MAX_CONTEXT
    const outside = found.score === 0 && !free
    await loadLocalModel(uid)
    await ensureListeners()
    const rules = att
      ? 'L’étudiant a joint une photo ou un document : son TEXTE est ci-dessous. Réponds d’abord avec ce TEXTE. Si la réponse n’y est pas complètement, complète avec tes connaissances en précisant « Hors de tes notes : » avant cette partie.'
      : free
      ? 'Réponds simplement et gentiment à sa question avec tes connaissances, en quelques phrases. Ne parle pas de ses notes.'
      : outside
      ? 'Aucune de ses notes ne parle de ce sujet. Réponds quand même avec tes connaissances générales, en quelques phrases, et commence ta réponse par « Hors de tes notes : ».'
      : 'Réponds d’abord avec ses NOTES ci-dessous. Si la réponse n’y est pas complètement, complète avec tes connaissances en précisant « Hors de tes notes : » avant cette partie.'
    const message = `Tu es Memo, l'assistant de révision d'un étudiant. Réponds en français simple, en quelques phrases.\n${rules}\n${found.text ? `\n${att ? 'TEXTE JOINT' : 'NOTES'} :\n${found.text}\n` : ''}\nQUESTION : ${question}`
    const c = await p.createChat()
    const chatId = c?.id ?? c?.chatId
    if (!chatId) throw new Error('Impossible de démarrer la discussion avec l’IA hors ligne.')
    const text = await new Promise<string>((resolve, reject) => {
      let first = 0, idle = 0, cap = 0
      const clear = () => { window.clearTimeout(first); window.clearTimeout(idle); window.clearTimeout(cap) }
      const me = { buf: '', done: (_t: string) => { /* remplacé ci-dessous */ }, touch: () => { /* remplacé ci-dessous */ } }
      const end = () => { clear(); if (current === me) current = null; resolve(me.buf) }
      me.done = () => end()
      me.touch = () => { window.clearTimeout(first); window.clearTimeout(idle); idle = window.setTimeout(end, IDLE_END) }
      first = window.setTimeout(() => { clear(); if (current === me) current = null; reject(new Error(`L’IA hors ligne n’a renvoyé aucun mot en ${ANSWER_TIMEOUT / 1000} secondes. Réessaie.`)) }, ANSWER_TIMEOUT)
      cap = window.setTimeout(end, MAX_TOTAL)
      current = me
      p.sendMessage({ chatId, message }).catch((e: unknown) => { clear(); if (current === me) current = null; reject(e instanceof Error ? e : new Error('Échec de l’IA hors ligne.')) })
    })
    let out = text.trim()
    if (!out) throw new Error('L’IA hors ligne n’a rien répondu. Réessaie.')
    // Le petit modèle oublie parfois la mention : on l'impose quand aucune note ne correspond.
    if (outside && !/^hors de tes notes/i.test(out)) out = OUTSIDE + out
    if (free) out += FREE_HINT
    return { text: out, outside, truncated }
  })
  queue = job.catch(() => undefined)
  return job
}
