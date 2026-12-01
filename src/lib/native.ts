// Pont entre l'application web et l'APK Android (Capacitor).
// Sur le site web, RIEN de ce fichier ne s'active : isNative() est faux et installNativeBridge() ne fait rien.
// Les modules Android (fichiers, partage, navigateur, voix…) sont appelés par leur nom grâce à @capacitor/core.

import { Capacitor, registerPlugin } from '@capacitor/core'

/** Vrai seulement dans l'APK Android (sur le site web, Capacitor répond « non »). */
export const isNative = (): boolean => {
  try { return Capacitor.isNativePlatform() } catch { return false }
}

const cache: Record<string, unknown> = {}
function plugin<T>(name: string): T | null {
  if (!isNative()) return null
  if (!(name in cache)) { try { cache[name] = registerPlugin<T>(name) } catch { cache[name] = null } }
  return (cache[name] as T | null) ?? null
}

interface FilesystemPlugin { writeFile(o: { path: string; data: string; directory: string; recursive?: boolean }): Promise<{ uri: string }> }
interface SharePlugin { share(o: { title?: string; url?: string; dialogTitle?: string }): Promise<unknown> }
interface BrowserPlugin { open(o: { url: string }): Promise<void>; close?(): Promise<void> }
interface AppPlugin { addListener(event: 'appUrlOpen', cb: (e: { url: string }) => void): unknown }
interface NetworkPlugin {
  getStatus(): Promise<{ connected: boolean }>
  addListener(event: 'networkStatusChange', cb: (s: { connected: boolean }) => void): unknown
}
interface FileOpenerPlugin { open(o: { filePath: string; contentType?: string; openWithDefault?: boolean }): Promise<void> }
interface TtsPlugin {
  speak(o: { text: string; lang: string; rate: number; pitch: number; volume: number; category?: string }): Promise<void>
  stop(): Promise<void>
}

/* ----------------------------- Fichiers : enregistrer, partager, ouvrir ----------------------------- */

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onerror = () => reject(r.error)
    r.onload = () => resolve(String(r.result).split(',')[1] ?? '')
    r.readAsDataURL(blob)
  })
}
const safeName = (n: string) => (n.replace(/[^\p{L}\p{N} ._-]/gu, '').trim() || 'memoa')

async function writeTemp(name: string, blob: Blob): Promise<string | null> {
  const fs = plugin<FilesystemPlugin>('Filesystem')
  if (!fs) return null
  const r = await fs.writeFile({ path: `memoa/${safeName(name)}`, data: await blobToBase64(blob), directory: 'CACHE', recursive: true })
  return r.uri
}

/** « Télécharger » : écrit le fichier puis ouvre le menu de partage Android (Enregistrer dans Drive, Fichiers, WhatsApp…). */
async function nativeSave(name: string, blob: Blob): Promise<void> {
  try {
    const uri = await writeTemp(name, blob)
    if (!uri) throw new Error('Fichiers indisponibles')
    await plugin<SharePlugin>('Share')?.share({ title: name, url: uri, dialogTitle: 'Enregistrer ou partager' })
  } catch (e) {
    const msg = e instanceof Error ? e.message : ''
    if (/cancel/i.test(msg)) return // l'étudiant a fermé le menu
    window.alert("Je n'ai pas pu enregistrer le fichier sur ce téléphone.")
  }
}

/** « Lire » : écrit le PDF puis l'ouvre avec le lecteur PDF du téléphone ; à défaut, menu de partage. */
async function nativeOpenPdf(name: string, blob: Blob): Promise<void> {
  try {
    const uri = await writeTemp(name, blob)
    if (!uri) throw new Error('Fichiers indisponibles')
    try {
      const opener = plugin<FileOpenerPlugin>('FileOpener')
      if (!opener) throw new Error('Lecteur indisponible')
      await opener.open({ filePath: uri, contentType: 'application/pdf', openWithDefault: true })
    } catch {
      await plugin<SharePlugin>('Share')?.share({ title: name, url: uri, dialogTitle: 'Ouvrir ou enregistrer le PDF' })
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : ''
    if (/cancel/i.test(msg)) return
    window.alert("Je n'ai pas pu ouvrir le PDF sur ce téléphone.")
  }
}

async function fetchBlob(url: string): Promise<Blob> {
  const res = await fetch(url)
  if (!res.ok) throw new Error('Téléchargement impossible')
  return res.blob()
}

function nameFromUrl(url: string, fallback: string): string {
  try {
    const u = new URL(url)
    const q = u.searchParams.get('download')
    if (q) return q
    const last = decodeURIComponent(u.pathname.split('/').pop() ?? '')
    if (last && /\.[a-z0-9]{2,4}$/i.test(last)) return last
  } catch { /* adresse inhabituelle */ }
  return fallback
}

function openExternal(url: string): void {
  const b = plugin<BrowserPlugin>('Browser')
  if (b) void b.open({ url }).catch(() => { /* rien à faire */ })
}

async function openUrl(url: string): Promise<void> {
  if (/^blob:/i.test(url)) { await nativeOpenPdf('memoa.pdf', await fetchBlob(url)); return }
  if (/^https?:/i.test(url)) {
    try {
      const blob = await fetchBlob(url)
      if (/pdf/i.test(blob.type) || /\.pdf($|\?)/i.test(url)) { await nativeOpenPdf(nameFromUrl(url, 'document.pdf'), blob); return }
    } catch { /* pas lisible en direct : on laisse le navigateur du téléphone s'en charger */ }
    openExternal(url)
  }
}

function installDownloads(): void {
  // « Télécharger » dans le code web = un lien invisible avec l'attribut download. Android ne sait pas le gérer seul.
  const realClick = HTMLAnchorElement.prototype.click
  HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
    if (this.hasAttribute('download') && /^(blob:|https?:)/i.test(this.href)) {
      const href = this.href
      const name = this.download || nameFromUrl(href, 'memoa')
      void fetchBlob(href).then((b) => nativeSave(name, b)).catch(() => window.alert("Le téléchargement n'a pas marché. Vérifie ta connexion et réessaie."))
      return
    }
    return realClick.call(this)
  }

  // « Lire / Voir » dans le code web = window.open(...). Android n'ouvre pas de nouvel onglet : on redirige.
  const fakeWindow = (): Window => {
    const w = {
      closed: false,
      close() { w.closed = true },
      focus() { /* rien */ },
      location: {
        set href(v: string) { void openUrl(v) },
        get href() { return '' },
        assign(v: string) { void openUrl(v) },
        replace(v: string) { void openUrl(v) }
      }
    }
    return w as unknown as Window
  }
  window.open = ((url?: string | URL) => {
    const u = url ? String(url) : ''
    if (!u) return fakeWindow() // fenêtre vide, remplie plus tard avec le PDF
    if (/^https?:/i.test(u)) { openExternal(u); return fakeWindow() } // ex. page de paiement : navigateur du téléphone
    void openUrl(u)
    return fakeWindow()
  }) as typeof window.open
}

/* ----------------------------- État du réseau (en ligne / hors ligne) ----------------------------- */

// Dans l'APK, navigator.onLine reste souvent « vrai » même sans réseau. On le remplace par l'état réel donné par Android,
// et on envoie les événements « online » / « offline » que l'application écoute déjà.
function installNetwork(): void {
  const net = plugin<NetworkPlugin>('Network')
  if (!net) return
  let connected = true
  try { Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => connected }) } catch { return }
  const apply = (c: boolean) => {
    if (c === connected) return
    connected = c
    window.dispatchEvent(new Event(c ? 'online' : 'offline'))
  }
  void net.getStatus().then((s) => apply(s.connected)).catch(() => { /* on garde l'état par défaut */ })
  try { net.addListener('networkStatusChange', (s) => apply(s.connected)) } catch { /* sans gravité */ }
}

/* ----------------------------- Lecture à voix haute ----------------------------- */

function installSpeech(): void {
  const w = window as unknown as Record<string, unknown>
  // Dans l'APK, la voix de Chrome (WebView) existe mais reste muette : on la remplace par le module Android de lecture.
  const tts = plugin<TtsPlugin>('TextToSpeech')
  if (!tts) return
  class Utterance {
    text: string
    lang = ''
    rate = 1
    pitch = 1
    volume = 1
    voice: unknown = null
    onend: ((e: unknown) => void) | null = null
    onerror: ((e: unknown) => void) | null = null
    constructor(text = '') { this.text = text }
  }
  let active: Utterance | null = null
  const synth = {
    speaking: false,
    pending: false,
    paused: false,
    getVoices: () => [] as unknown[],
    addEventListener: () => { /* rien */ },
    removeEventListener: () => { /* rien */ },
    pause: () => { /* l'application gère la pause elle-même (arrêt puis relecture) */ },
    resume: () => { /* idem */ },
    speak(u: Utterance) {
      active = u
      synth.speaking = true
      void tts.speak({ text: u.text, lang: u.lang || 'fr-FR', rate: u.rate || 1, pitch: u.pitch || 1, volume: u.volume || 1, category: 'ambient' })
        .then(() => { if (active === u) { active = null; synth.speaking = false; u.onend?.({}) } })
        .catch(() => { if (active === u) { active = null; synth.speaking = false; u.onerror?.({ error: 'synthesis-failed' }) } })
    },
    cancel() {
      active = null
      synth.speaking = false
      void tts.stop().catch(() => { /* rien à arrêter */ })
    }
  }
  w.speechSynthesis = synth
  w.SpeechSynthesisUtterance = Utterance
}

/* ----------------------------- Connexion Google ----------------------------- */

/** Adresse de retour de Google vers l'APK. À déclarer aussi dans Supabase (Authentication, URL Configuration, Redirect URLs). */
export const NATIVE_REDIRECT = 'com.memoaacademia.app://auth'

// Le client Supabase est passé en paramètre : ce fichier n'a donc aucune dépendance au reste de l'application.
interface AuthClient {
  auth: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    signInWithOAuth(o: any): Promise<any>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    exchangeCodeForSession(code: string): Promise<any>
  }
}

/** Google refuse de s'ouvrir dans une application : on l'ouvre dans le navigateur du téléphone, qui nous renvoie ensuite le code. */
export async function nativeGoogleSignIn(client: AuthClient): Promise<void> {
  const browser = plugin<BrowserPlugin>('Browser')
  if (!browser) throw new Error('Le navigateur du téléphone est indisponible.')
  const res = await client.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: NATIVE_REDIRECT, skipBrowserRedirect: true } })
  if (res.error) throw res.error
  const url = res.data?.url as string | undefined
  if (!url) throw new Error('Connexion Google indisponible.')
  await browser.open({ url })
}

function installAuthReturn(client: AuthClient | null): void {
  const app = plugin<AppPlugin>('App')
  if (!app || !client) return
  app.addListener('appUrlOpen', (e) => {
    if (!e.url.startsWith(NATIVE_REDIRECT)) return
    void (async () => {
      try { await plugin<BrowserPlugin>('Browser')?.close?.() } catch { /* déjà fermé */ }
      try {
        const u = new URL(e.url)
        const code = u.searchParams.get('code')
        if (!code) throw new Error(u.searchParams.get('error_description') ?? 'Retour de connexion invalide.')
        const r = await client.auth.exchangeCodeForSession(code)
        if (r.error) throw r.error
      } catch {
        window.alert("La connexion avec Google n'a pas abouti. Réessaie, ou connecte-toi avec ton e-mail.")
      }
    })()
  })
}

/** À appeler une fois au démarrage. Sur le site web : ne fait rien. */
export function installNativeBridge(client: AuthClient | null): void {
  if (!isNative()) return
  try { installDownloads() } catch { /* sans gravité */ }
  try { installNetwork() } catch { /* sans gravité */ }
  try { installSpeech() } catch { /* sans gravité */ }
  try { installAuthReturn(client) } catch { /* sans gravité */ }
}// Pont entre l'application web et l'APK Android (Capacitor).
// Sur le site web, RIEN de ce fichier ne s'active : isNative() est faux et installNativeBridge() ne fait rien.
// Les modules Android (fichiers, partage, navigateur, voix…) sont appelés par leur nom grâce à @capacitor/core.

import { Capacitor, registerPlugin } from '@capacitor/core'

/** Vrai seulement dans l'APK Android (sur le site web, Capacitor répond « non »). */
export const isNative = (): boolean => {
  try { return Capacitor.isNativePlatform() } catch { return false }
}

const cache: Record<string, unknown> = {}
function plugin<T>(name: string): T | null {
  if (!isNative()) return null
  if (!(name in cache)) { try { cache[name] = registerPlugin<T>(name) } catch { cache[name] = null } }
  return (cache[name] as T | null) ?? null
}

interface FilesystemPlugin { writeFile(o: { path: string; data: string; directory: string; recursive?: boolean }): Promise<{ uri: string }> }
interface SharePlugin { share(o: { title?: string; url?: string; dialogTitle?: string }): Promise<unknown> }
interface BrowserPlugin { open(o: { url: string }): Promise<void>; close?(): Promise<void> }
interface AppPlugin { addListener(event: 'appUrlOpen', cb: (e: { url: string }) => void): unknown }
interface NetworkPlugin {
  getStatus(): Promise<{ connected: boolean }>
  addListener(event: 'networkStatusChange', cb: (s: { connected: boolean }) => void): unknown
}
interface FileOpenerPlugin { open(o: { filePath: string; contentType?: string; openWithDefault?: boolean }): Promise<void> }
interface TtsPlugin {
  speak(o: { text: string; lang: string; rate: number; pitch: number; volume: number; category?: string }): Promise<void>
  stop(): Promise<void>
}

/* ----------------------------- Fichiers : enregistrer, partager, ouvrir ----------------------------- */

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onerror = () => reject(r.error)
    r.onload = () => resolve(String(r.result).split(',')[1] ?? '')
    r.readAsDataURL(blob)
  })
}
const safeName = (n: string) => (n.replace(/[^\p{L}\p{N} ._-]/gu, '').trim() || 'memoa')

async function writeTemp(name: string, blob: Blob): Promise<string | null> {
  const fs = plugin<FilesystemPlugin>('Filesystem')
  if (!fs) return null
  const r = await fs.writeFile({ path: `memoa/${safeName(name)}`, data: await blobToBase64(blob), directory: 'CACHE', recursive: true })
  return r.uri
}

/** « Télécharger » : écrit le fichier puis ouvre le menu de partage Android (Enregistrer dans Drive, Fichiers, WhatsApp…). */
async function nativeSave(name: string, blob: Blob): Promise<void> {
  try {
    const uri = await writeTemp(name, blob)
    if (!uri) throw new Error('Fichiers indisponibles')
    await plugin<SharePlugin>('Share')?.share({ title: name, url: uri, dialogTitle: 'Enregistrer ou partager' })
  } catch (e) {
    const msg = e instanceof Error ? e.message : ''
    if (/cancel/i.test(msg)) return // l'étudiant a fermé le menu
    window.alert("Je n'ai pas pu enregistrer le fichier sur ce téléphone.")
  }
}

/** « Lire » : écrit le PDF puis l'ouvre avec le lecteur PDF du téléphone ; à défaut, menu de partage. */
async function nativeOpenPdf(name: string, blob: Blob): Promise<void> {
  try {
    const uri = await writeTemp(name, blob)
    if (!uri) throw new Error('Fichiers indisponibles')
    try {
      const opener = plugin<FileOpenerPlugin>('FileOpener')
      if (!opener) throw new Error('Lecteur indisponible')
      await opener.open({ filePath: uri, contentType: 'application/pdf', openWithDefault: true })
    } catch {
      await plugin<SharePlugin>('Share')?.share({ title: name, url: uri, dialogTitle: 'Ouvrir ou enregistrer le PDF' })
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : ''
    if (/cancel/i.test(msg)) return
    window.alert("Je n'ai pas pu ouvrir le PDF sur ce téléphone.")
  }
}

async function fetchBlob(url: string): Promise<Blob> {
  const res = await fetch(url)
  if (!res.ok) throw new Error('Téléchargement impossible')
  return res.blob()
}

function nameFromUrl(url: string, fallback: string): string {
  try {
    const u = new URL(url)
    const q = u.searchParams.get('download')
    if (q) return q
    const last = decodeURIComponent(u.pathname.split('/').pop() ?? '')
    if (last && /\.[a-z0-9]{2,4}$/i.test(last)) return last
  } catch { /* adresse inhabituelle */ }
  return fallback
}

function openExternal(url: string): void {
  const b = plugin<BrowserPlugin>('Browser')
  if (b) void b.open({ url }).catch(() => { /* rien à faire */ })
}

async function openUrl(url: string): Promise<void> {
  if (/^blob:/i.test(url)) { await nativeOpenPdf('memoa.pdf', await fetchBlob(url)); return }
  if (/^https?:/i.test(url)) {
    try {
      const blob = await fetchBlob(url)
      if (/pdf/i.test(blob.type) || /\.pdf($|\?)/i.test(url)) { await nativeOpenPdf(nameFromUrl(url, 'document.pdf'), blob); return }
    } catch { /* pas lisible en direct : on laisse le navigateur du téléphone s'en charger */ }
    openExternal(url)
  }
}

function installDownloads(): void {
  // « Télécharger » dans le code web = un lien invisible avec l'attribut download. Android ne sait pas le gérer seul.
  const realClick = HTMLAnchorElement.prototype.click
  HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
    if (this.hasAttribute('download') && /^(blob:|https?:)/i.test(this.href)) {
      const href = this.href
      const name = this.download || nameFromUrl(href, 'memoa')
      void fetchBlob(href).then((b) => nativeSave(name, b)).catch(() => window.alert("Le téléchargement n'a pas marché. Vérifie ta connexion et réessaie."))
      return
    }
    return realClick.call(this)
  }

  // « Lire / Voir » dans le code web = window.open(...). Android n'ouvre pas de nouvel onglet : on redirige.
  const fakeWindow = (): Window => {
    const w = {
      closed: false,
      close() { w.closed = true },
      focus() { /* rien */ },
      location: {
        set href(v: string) { void openUrl(v) },
        get href() { return '' },
        assign(v: string) { void openUrl(v) },
        replace(v: string) { void openUrl(v) }
      }
    }
    return w as unknown as Window
  }
  window.open = ((url?: string | URL) => {
    const u = url ? String(url) : ''
    if (!u) return fakeWindow() // fenêtre vide, remplie plus tard avec le PDF
    if (/^https?:/i.test(u)) { openExternal(u); return fakeWindow() } // ex. page de paiement : navigateur du téléphone
    void openUrl(u)
    return fakeWindow()
  }) as typeof window.open
}

/* ----------------------------- État du réseau (en ligne / hors ligne) ----------------------------- */

// Dans l'APK, navigator.onLine reste souvent « vrai » même sans réseau. On le remplace par l'état réel donné par Android,
// et on envoie les événements « online » / « offline » que l'application écoute déjà.
function installNetwork(): void {
  const net = plugin<NetworkPlugin>('Network')
  if (!net) return
  let connected = true
  try { Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => connected }) } catch { return }
  const apply = (c: boolean) => {
    if (c === connected) return
    connected = c
    window.dispatchEvent(new Event(c ? 'online' : 'offline'))
  }
  void net.getStatus().then((s) => apply(s.connected)).catch(() => { /* on garde l'état par défaut */ })
  try { net.addListener('networkStatusChange', (s) => apply(s.connected)) } catch { /* sans gravité */ }
}

/* ----------------------------- Lecture à voix haute ----------------------------- */

function installSpeech(): void {
  const w = window as unknown as Record<string, unknown>
  // Dans l'APK, la voix de Chrome (WebView) existe mais reste muette : on la remplace par le module Android de lecture.
  const tts = plugin<TtsPlugin>('TextToSpeech')
  if (!tts) return
  class Utterance {
    text: string
    lang = ''
    rate = 1
    pitch = 1
    volume = 1
    voice: unknown = null
    onend: ((e: unknown) => void) | null = null
    onerror: ((e: unknown) => void) | null = null
    constructor(text = '') { this.text = text }
  }
  let active: Utterance | null = null
  const synth = {
    speaking: false,
    pending: false,
    paused: false,
    getVoices: () => [] as unknown[],
    addEventListener: () => { /* rien */ },
    removeEventListener: () => { /* rien */ },
    pause: () => { /* l'application gère la pause elle-même (arrêt puis relecture) */ },
    resume: () => { /* idem */ },
    speak(u: Utterance) {
      active = u
      synth.speaking = true
      void tts.speak({ text: u.text, lang: u.lang || 'fr-FR', rate: u.rate || 1, pitch: u.pitch || 1, volume: u.volume || 1, category: 'ambient' })
        .then(() => { if (active === u) { active = null; synth.speaking = false; u.onend?.({}) } })
        .catch(() => { if (active === u) { active = null; synth.speaking = false; u.onerror?.({ error: 'synthesis-failed' }) } })
    },
    cancel() {
      active = null
      synth.speaking = false
      void tts.stop().catch(() => { /* rien à arrêter */ })
    }
  }
  w.speechSynthesis = synth
  w.SpeechSynthesisUtterance = Utterance
}

/* ----------------------------- Connexion Google ----------------------------- */

/** Adresse de retour de Google vers l'APK. À déclarer aussi dans Supabase (Authentication, URL Configuration, Redirect URLs). */
export const NATIVE_REDIRECT = 'com.memoaacademia.app://auth'

// Le client Supabase est passé en paramètre : ce fichier n'a donc aucune dépendance au reste de l'application.
interface AuthClient {
  auth: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    signInWithOAuth(o: any): Promise<any>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    exchangeCodeForSession(code: string): Promise<any>
  }
}

/** Google refuse de s'ouvrir dans une application : on l'ouvre dans le navigateur du téléphone, qui nous renvoie ensuite le code. */
export async function nativeGoogleSignIn(client: AuthClient): Promise<void> {
  const browser = plugin<BrowserPlugin>('Browser')
  if (!browser) throw new Error('Le navigateur du téléphone est indisponible.')
  const res = await client.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: NATIVE_REDIRECT, skipBrowserRedirect: true } })
  if (res.error) throw res.error
  const url = res.data?.url as string | undefined
  if (!url) throw new Error('Connexion Google indisponible.')
  await browser.open({ url })
}

function installAuthReturn(client: AuthClient | null): void {
  const app = plugin<AppPlugin>('App')
  if (!app || !client) return
  app.addListener('appUrlOpen', (e) => {
    if (!e.url.startsWith(NATIVE_REDIRECT)) return
    void (async () => {
      try { await plugin<BrowserPlugin>('Browser')?.close?.() } catch { /* déjà fermé */ }
      try {
        const u = new URL(e.url)
        const code = u.searchParams.get('code')
        if (!code) throw new Error(u.searchParams.get('error_description') ?? 'Retour de connexion invalide.')
        const r = await client.auth.exchangeCodeForSession(code)
        if (r.error) throw r.error
      } catch {
        window.alert("La connexion avec Google n'a pas abouti. Réessaie, ou connecte-toi avec ton e-mail.")
      }
    })()
  })
}

/** À appeler une fois au démarrage. Sur le site web : ne fait rien. */
export function installNativeBridge(client: AuthClient | null): void {
  if (!isNative()) return
  try { installDownloads() } catch { /* sans gravité */ }
  try { installNetwork() } catch { /* sans gravité */ }
  try { installSpeech() } catch { /* sans gravité */ }
  try { installAuthReturn(client) } catch { /* sans gravité */ }
}// Pont entre l'application web et l'APK Android (Capacitor).
// Sur le site web, RIEN de ce fichier ne s'active : isNative() est faux et installNativeBridge() ne fait rien.
// Les modules Android (fichiers, partage, navigateur, voix…) sont appelés par leur nom grâce à @capacitor/core.

import { Capacitor, registerPlugin } from '@capacitor/core'

/** Vrai seulement dans l'APK Android (sur le site web, Capacitor répond « non »). */
export const isNative = (): boolean => {
  try { return Capacitor.isNativePlatform() } catch { return false }
}

const cache: Record<string, unknown> = {}
function plugin<T>(name: string): T | null {
  if (!isNative()) return null
  if (!(name in cache)) { try { cache[name] = registerPlugin<T>(name) } catch { cache[name] = null } }
  return (cache[name] as T | null) ?? null
}

interface FilesystemPlugin { writeFile(o: { path: string; data: string; directory: string; recursive?: boolean }): Promise<{ uri: string }> }
interface SharePlugin { share(o: { title?: string; url?: string; dialogTitle?: string }): Promise<unknown> }
interface BrowserPlugin { open(o: { url: string }): Promise<void>; close?(): Promise<void> }
interface AppPlugin { addListener(event: 'appUrlOpen', cb: (e: { url: string }) => void): unknown }
interface NetworkPlugin {
  getStatus(): Promise<{ connected: boolean }>
  addListener(event: 'networkStatusChange', cb: (s: { connected: boolean }) => void): unknown
}
interface FileOpenerPlugin { open(o: { filePath: string; contentType?: string; openWithDefault?: boolean }): Promise<void> }
interface TtsPlugin {
  speak(o: { text: string; lang: string; rate: number; pitch: number; volume: number; category?: string }): Promise<void>
  stop(): Promise<void>
}

/* ----------------------------- Fichiers : enregistrer, partager, ouvrir ----------------------------- */

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onerror = () => reject(r.error)
    r.onload = () => resolve(String(r.result).split(',')[1] ?? '')
    r.readAsDataURL(blob)
  })
}
const safeName = (n: string) => (n.replace(/[^\p{L}\p{N} ._-]/gu, '').trim() || 'memoa')

async function writeTemp(name: string, blob: Blob): Promise<string | null> {
  const fs = plugin<FilesystemPlugin>('Filesystem')
  if (!fs) return null
  const r = await fs.writeFile({ path: `memoa/${safeName(name)}`, data: await blobToBase64(blob), directory: 'CACHE', recursive: true })
  return r.uri
}

/** « Télécharger » : écrit le fichier puis ouvre le menu de partage Android (Enregistrer dans Drive, Fichiers, WhatsApp…). */
async function nativeSave(name: string, blob: Blob): Promise<void> {
  try {
    const uri = await writeTemp(name, blob)
    if (!uri) throw new Error('Fichiers indisponibles')
    await plugin<SharePlugin>('Share')?.share({ title: name, url: uri, dialogTitle: 'Enregistrer ou partager' })
  } catch (e) {
    const msg = e instanceof Error ? e.message : ''
    if (/cancel/i.test(msg)) return // l'étudiant a fermé le menu
    window.alert("Je n'ai pas pu enregistrer le fichier sur ce téléphone.")
  }
}

/** « Lire » : écrit le PDF puis l'ouvre avec le lecteur PDF du téléphone ; à défaut, menu de partage. */
async function nativeOpenPdf(name: string, blob: Blob): Promise<void> {
  try {
    const uri = await writeTemp(name, blob)
    if (!uri) throw new Error('Fichiers indisponibles')
    try {
      const opener = plugin<FileOpenerPlugin>('FileOpener')
      if (!opener) throw new Error('Lecteur indisponible')
      await opener.open({ filePath: uri, contentType: 'application/pdf', openWithDefault: true })
    } catch {
      await plugin<SharePlugin>('Share')?.share({ title: name, url: uri, dialogTitle: 'Ouvrir ou enregistrer le PDF' })
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : ''
    if (/cancel/i.test(msg)) return
    window.alert("Je n'ai pas pu ouvrir le PDF sur ce téléphone.")
  }
}

async function fetchBlob(url: string): Promise<Blob> {
  const res = await fetch(url)
  if (!res.ok) throw new Error('Téléchargement impossible')
  return res.blob()
}

function nameFromUrl(url: string, fallback: string): string {
  try {
    const u = new URL(url)
    const q = u.searchParams.get('download')
    if (q) return q
    const last = decodeURIComponent(u.pathname.split('/').pop() ?? '')
    if (last && /\.[a-z0-9]{2,4}$/i.test(last)) return last
  } catch { /* adresse inhabituelle */ }
  return fallback
}

function openExternal(url: string): void {
  const b = plugin<BrowserPlugin>('Browser')
  if (b) void b.open({ url }).catch(() => { /* rien à faire */ })
}

async function openUrl(url: string): Promise<void> {
  if (/^blob:/i.test(url)) { await nativeOpenPdf('memoa.pdf', await fetchBlob(url)); return }
  if (/^https?:/i.test(url)) {
    try {
      const blob = await fetchBlob(url)
      if (/pdf/i.test(blob.type) || /\.pdf($|\?)/i.test(url)) { await nativeOpenPdf(nameFromUrl(url, 'document.pdf'), blob); return }
    } catch { /* pas lisible en direct : on laisse le navigateur du téléphone s'en charger */ }
    openExternal(url)
  }
}

function installDownloads(): void {
  // « Télécharger » dans le code web = un lien invisible avec l'attribut download. Android ne sait pas le gérer seul.
  const realClick = HTMLAnchorElement.prototype.click
  HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
    if (this.hasAttribute('download') && /^(blob:|https?:)/i.test(this.href)) {
      const href = this.href
      const name = this.download || nameFromUrl(href, 'memoa')
      void fetchBlob(href).then((b) => nativeSave(name, b)).catch(() => window.alert("Le téléchargement n'a pas marché. Vérifie ta connexion et réessaie."))
      return
    }
    return realClick.call(this)
  }

  // « Lire / Voir » dans le code web = window.open(...). Android n'ouvre pas de nouvel onglet : on redirige.
  const fakeWindow = (): Window => {
    const w = {
      closed: false,
      close() { w.closed = true },
      focus() { /* rien */ },
      location: {
        set href(v: string) { void openUrl(v) },
        get href() { return '' },
        assign(v: string) { void openUrl(v) },
        replace(v: string) { void openUrl(v) }
      }
    }
    return w as unknown as Window
  }
  window.open = ((url?: string | URL) => {
    const u = url ? String(url) : ''
    if (!u) return fakeWindow() // fenêtre vide, remplie plus tard avec le PDF
    if (/^https?:/i.test(u)) { openExternal(u); return fakeWindow() } // ex. page de paiement : navigateur du téléphone
    void openUrl(u)
    return fakeWindow()
  }) as typeof window.open
}

/* ----------------------------- État du réseau (en ligne / hors ligne) ----------------------------- */

// Dans l'APK, navigator.onLine reste souvent « vrai » même sans réseau. On le remplace par l'état réel donné par Android,
// et on envoie les événements « online » / « offline » que l'application écoute déjà.
function installNetwork(): void {
  const net = plugin<NetworkPlugin>('Network')
  if (!net) return
  let connected = true
  try { Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => connected }) } catch { return }
  const apply = (c: boolean) => {
    if (c === connected) return
    connected = c
    window.dispatchEvent(new Event(c ? 'online' : 'offline'))
  }
  void net.getStatus().then((s) => apply(s.connected)).catch(() => { /* on garde l'état par défaut */ })
  try { net.addListener('networkStatusChange', (s) => apply(s.connected)) } catch { /* sans gravité */ }
}

/* ----------------------------- Lecture à voix haute ----------------------------- */

function installSpeech(): void {
  const w = window as unknown as Record<string, unknown>
  // Dans l'APK, la voix de Chrome (WebView) existe mais reste muette : on la remplace par le module Android de lecture.
  const tts = plugin<TtsPlugin>('TextToSpeech')
  if (!tts) return
  class Utterance {
    text: string
    lang = ''
    rate = 1
    pitch = 1
    volume = 1
    voice: unknown = null
    onend: ((e: unknown) => void) | null = null
    onerror: ((e: unknown) => void) | null = null
    constructor(text = '') { this.text = text }
  }
  let active: Utterance | null = null
  const synth = {
    speaking: false,
    pending: false,
    paused: false,
    getVoices: () => [] as unknown[],
    addEventListener: () => { /* rien */ },
    removeEventListener: () => { /* rien */ },
    pause: () => { /* l'application gère la pause elle-même (arrêt puis relecture) */ },
    resume: () => { /* idem */ },
    speak(u: Utterance) {
      active = u
      synth.speaking = true
      void tts.speak({ text: u.text, lang: u.lang || 'fr-FR', rate: u.rate || 1, pitch: u.pitch || 1, volume: u.volume || 1, category: 'ambient' })
        .then(() => { if (active === u) { active = null; synth.speaking = false; u.onend?.({}) } })
        .catch(() => { if (active === u) { active = null; synth.speaking = false; u.onerror?.({ error: 'synthesis-failed' }) } })
    },
    cancel() {
      active = null
      synth.speaking = false
      void tts.stop().catch(() => { /* rien à arrêter */ })
    }
  }
  w.speechSynthesis = synth
  w.SpeechSynthesisUtterance = Utterance
}

/* ----------------------------- Connexion Google ----------------------------- */

/** Adresse de retour de Google vers l'APK. À déclarer aussi dans Supabase (Authentication, URL Configuration, Redirect URLs). */
export const NATIVE_REDIRECT = 'com.memoaacademia.app://auth'

// Le client Supabase est passé en paramètre : ce fichier n'a donc aucune dépendance au reste de l'application.
interface AuthClient {
  auth: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    signInWithOAuth(o: any): Promise<any>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    exchangeCodeForSession(code: string): Promise<any>
  }
}

/** Google refuse de s'ouvrir dans une application : on l'ouvre dans le navigateur du téléphone, qui nous renvoie ensuite le code. */
export async function nativeGoogleSignIn(client: AuthClient): Promise<void> {
  const browser = plugin<BrowserPlugin>('Browser')
  if (!browser) throw new Error('Le navigateur du téléphone est indisponible.')
  const res = await client.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: NATIVE_REDIRECT, skipBrowserRedirect: true } })
  if (res.error) throw res.error
  const url = res.data?.url as string | undefined
  if (!url) throw new Error('Connexion Google indisponible.')
  await browser.open({ url })
}

function installAuthReturn(client: AuthClient | null): void {
  const app = plugin<AppPlugin>('App')
  if (!app || !client) return
  app.addListener('appUrlOpen', (e) => {
    if (!e.url.startsWith(NATIVE_REDIRECT)) return
    void (async () => {
      try { await plugin<BrowserPlugin>('Browser')?.close?.() } catch { /* déjà fermé */ }
      try {
        const u = new URL(e.url)
        const code = u.searchParams.get('code')
        if (!code) throw new Error(u.searchParams.get('error_description') ?? 'Retour de connexion invalide.')
        const r = await client.auth.exchangeCodeForSession(code)
        if (r.error) throw r.error
      } catch {
        window.alert("La connexion avec Google n'a pas abouti. Réessaie, ou connecte-toi avec ton e-mail.")
      }
    })()
  })
}

/** À appeler une fois au démarrage. Sur le site web : ne fait rien. */
export function installNativeBridge(client: AuthClient | null): void {
  if (!isNative()) return
  try { installDownloads() } catch { /* sans gravité */ }
  try { installNetwork() } catch { /* sans gravité */ }
  try { installSpeech() } catch { /* sans gravité */ }
  try { installAuthReturn(client) } catch { /* sans gravité */ }
}
