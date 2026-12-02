import { useEffect, useRef, useState } from 'react'

/* ÉCRAN DE TEST CACHÉ (branche llm-test seulement) : adresse  #/test-ia
   Sert à essayer le modèle d'IA hors ligne sur le téléphone. Ne jamais fusionner dans apk ni main. */

const MODEL_URL = 'https://huggingface.co/itsalex17/memoa-llm-test/resolve/main/gemma3-1b-it-int4.task'
const MODEL_FILE = 'gemma3-1b-it-int4.task'

// Petites notes fictives : on vérifie que le modèle répond à partir d'elles et n'invente pas.
const NOTES = `Cours de biologie, chapitre 3 : la cellule.
La mitochondrie produit l'énergie de la cellule sous forme d'ATP. Le noyau contient l'ADN. Le ribosome fabrique les protéines.
La membrane cellulaire contrôle ce qui entre et sort de la cellule.`

const QUESTIONS = [
  'Quel organite produit l\'énergie de la cellule ?',
  'Où se trouve l\'ADN ?',
  'À quoi sert le ribosome ?',
  'Quelle est la capitale de la France ?',
]

/* eslint-disable @typescript-eslint/no-explicit-any */
// On renvoie le plugin DANS une boîte {p}, sinon l'attente (await) ne finit jamais.
async function loadPlugin(log: (s: string) => void): Promise<{ p: any }> {
  const mod: any = await import('@capgo/capacitor-llm')
  log('Exports du module : ' + Object.keys(mod).join(', '))
  const direct = mod.CapacitorLLM ?? mod.LLM ?? mod.CapgoLLM
  if (direct) return { p: direct }
  for (const k of Object.keys(mod)) {
    if (mod[k] && typeof mod[k].getReadiness === 'function') return { p: mod[k] }
  }
  throw new Error('Plugin introuvable dans le module.')
}

export default function LlmTest() {
  const [lines, setLines] = useState<string[]>([])
  const [answer, setAnswer] = useState('')
  const [path, setPath] = useState(MODEL_FILE)
  const [question, setQuestion] = useState(QUESTIONS[0])
  const [busy, setBusy] = useState(false)
  const plugin = useRef<any>(null)
  const chat = useRef<string | null>(null)
  const listening = useRef(false)
  const answerRef = useRef('')

  const log = (s: string) => setLines((l) => [...l, new Date().toLocaleTimeString() + '  ' + s].slice(-60))
  const show = (x: unknown) => { try { return JSON.stringify(x) } catch { return String(x) } }

  async function get(): Promise<{ p: any }> {
    if (!plugin.current) plugin.current = await loadPlugin(log)
    return plugin.current as { p: any }
  }

  async function run(name: string, fn: (p: any) => Promise<unknown>) {
    setBusy(true)
    log('▶ ' + name)
    try {
      const h = await get()
      const r = await fn(h.p)
      log('✔ ' + name + ' : ' + show(r))
      return r
    } catch (e: any) {
      log('✘ ' + name + ' : ' + (e?.message || show(e)))
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    let off: Array<{ remove: () => void }> = []
    ;(async () => {
      try {
        const h = await get()
        const h1 = await h.p.addListener('downloadProgress', (e: unknown) => log('téléchargement : ' + show(e)))
        off = [h1]
      } catch (e: any) {
        log('Plugin non chargé : ' + (e?.message || show(e)))
      }
    })()
    return () => off.forEach((h) => { try { h.remove() } catch { /* rien */ } })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  async function ask() {
    answerRef.current = ''
    setAnswer('')
    await run('Question', async (p) => {
      if (!listening.current) {
        await p.addListener('textFromAi', (e: any) => {
          answerRef.current += typeof e?.text === 'string' ? e.text : ''
          setAnswer(answerRef.current)
        })
        await p.addListener('aiFinished', () => log('Réponse terminée.'))
        listening.current = true
      }
      if (!chat.current) {
        const c = await p.createChat()
        chat.current = c?.id ?? c?.chatId ?? null
        log('Discussion créée : ' + show(c))
      }
      const message = 'Réponds en français, uniquement à partir de ces notes. Si la réponse n\'y est pas, dis « Je ne trouve pas dans tes notes ».\n\nNOTES :\n' + NOTES + '\n\nQUESTION : ' + question
      return p.sendMessage({ chatId: chat.current, message })
    })
  }

  const btn: React.CSSProperties = { padding: '12px 14px', borderRadius: 12, border: '1px solid #888', background: 'transparent', color: 'inherit', fontSize: 15, fontWeight: 600, textAlign: 'left' }

  return (
    <main style={{ padding: 16, paddingTop: 'calc(16px + env(safe-area-inset-top, 0px))', display: 'flex', flexDirection: 'column', gap: 12, fontSize: 14 }}>
      <h1 style={{ fontSize: 20, margin: 0 }}>Test IA hors ligne (jetable)</h1>
      <p style={{ margin: 0, opacity: 0.8 }}>Fais les boutons dans l'ordre, un par un.</p>

      <button style={btn} disabled={busy} onClick={() => run('1. État du plugin', (p) => p.getReadiness())}>1. Voir l'état du plugin</button>
      <button style={btn} disabled={busy} onClick={() => run('2. Télécharger le modèle (Wi-Fi, ~555 Mo)', async (p) => {
        const r: any = await p.downloadModel({ url: MODEL_URL, filename: MODEL_FILE })
        if (r?.path) setPath(r.path)
        return r
      })}>2. Télécharger le modèle (en Wi-Fi)</button>

      <label>Chemin du modèle (change-le seulement si l'étape 2 en donne un autre) :
        <input value={path} onChange={(e) => setPath(e.target.value)} style={{ width: '100%', padding: 10, marginTop: 4, boxSizing: 'border-box' }} />
      </label>
      <button style={btn} disabled={busy} onClick={() => run('3. Charger le modèle', (p) => p.setModel({ path, modelType: 'task', maxTokens: 1024, topk: 40, temperature: 0.7 }))}>3. Charger le modèle</button>

      <label>Question (les notes de test parlent de la cellule) :
        <select value={question} onChange={(e) => setQuestion(e.target.value)} style={{ width: '100%', padding: 10, marginTop: 4 }}>
          {QUESTIONS.map((q) => <option key={q}>{q}</option>)}
        </select>
      </label>
      <button style={btn} disabled={busy} onClick={ask}>4. Poser la question</button>

      <div style={{ whiteSpace: 'pre-wrap', border: '1px solid #888', borderRadius: 12, padding: 12, minHeight: 60 }}>{answer || 'La réponse apparaîtra ici.'}</div>

      <details open>
        <summary>Journal (à m'envoyer en capture)</summary>
        <pre style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: 12 }}>{lines.join('\n')}</pre>
      </details>
    </main>
  )
}
