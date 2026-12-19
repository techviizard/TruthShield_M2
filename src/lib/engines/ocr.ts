
import sharp from 'sharp'
import { vlmImageAnalysis } from '@/lib/ai'
import { createWorker } from 'tesseract.js'

export interface OcrResult {
  text: string
  language: string
  confidence: number
  blocks: {
    text: string
    bbox?: { x: number; y: number; w: number; h: number }
  }[]
  preprocessing: string[]
  detectedScripts: { code: string; label: string }[]
}

// Supported Tesseract language models
const LANGUAGE_MODELS: Record<string, string> = {
  en: 'eng',
  te: 'tel',
  hi: 'hin',
  ta: 'tam',
  kn: 'kan',
  ml: 'mal',
  bn: 'ben',
  gu: 'guj',
  ur: 'urd',
  mr: 'mar',
}
// Script detection using Unicode ranges
const SCRIPT_PATTERNS: Array<{
  code: string
  label: string
  re: RegExp
}> = [
  {
    code: 'hi',
    label: 'Devanagari',
    re: /[\u0900-\u0963\u0966-\u097F]/u, // excludes shared danda ।॥
  },
  {
    code: 'bn',
    label: 'Bengali',
    re: /[\u0980-\u09FF]/u,
  },
  {
    code: 'pa',
    label: 'Gurmukhi (Punjabi)',
    re: /[\u0A00-\u0A7F]/u,
  },
  {
    code: 'gu',
    label: 'Gujarati',
    re: /[\u0A80-\u0AFF]/u,
  },
  {
    code: 'ta',
    label: 'Tamil',
    re: /[\u0B80-\u0BFF]/u,
  },
  {
    code: 'te',
    label: 'Telugu',
    re: /[\u0C00-\u0C7F]/u,
  },
  {
    code: 'kn',
    label: 'Kannada',
    re: /[\u0C80-\u0CFF]/u,
  },
  {
    code: 'ml',
    label: 'Malayalam',
    re: /[\u0D00-\u0D7F]/u,
  },
  {
  
  code: 'ur',
  label: 'Arabic script (possible Urdu)',
  re: /[\u0621-\u063A\u0641-\u064A\u066E-\u06D3\u06FA-\u06FC]/u,
},

  {
    code: 'en',
    label: 'Latin script',
    re: /[a-zA-Z]/u,
  },
]


// Image preprocessing for screenshots and quote images
export async function preprocessForOcr(
  input: Buffer
): Promise<{ buffer: Buffer; steps: string[] }> {
  const steps: string[] = []

  let pipe = sharp(input).rotate()
  steps.push('exif_rotate')

  const meta = await sharp(input).metadata()
  const width = meta.width ?? 0

  if (width > 0 && width < 1200) {
    pipe = pipe.resize({
      width: 1200,
      withoutEnlargement: false,
    })
    steps.push('resize_1200')
  }

  pipe = pipe
    .greyscale()
    .normalize()
    .sharpen()

  steps.push('greyscale', 'normalize', 'sharpen')

  const buffer = await pipe.png().toBuffer()

  return { buffer, steps }
}

// Detect all scripts present in extracted text
export function detectScripts(
  text: string
): { code: string; label: string }[] {
  const counts = SCRIPT_PATTERNS.map((p) => ({
    code: p.code,
    label: p.label,
    n: (text.match(new RegExp(p.re.source, 'gu')) ?? []).length,
  }))
  const total = counts.reduce((a, c) => a + c.n, 0)
  const max = Math.max(0, ...counts.map((c) => c.n))
  if (total === 0) return []
  // A script counts only if it is a real part of the text, not one stray symbol.
  return counts
    .filter((c) => c.n > 0 && (c.n === max || c.n / total >= 0.1))
    .map(({ code, label }) => ({ code, label }))
}


// Determine language models for the selected mode
function getLanguageModels(selectedLanguage: string): string[] {
  if (selectedLanguage === 'auto') {
    return ['eng']
  }

  const selectedModel = LANGUAGE_MODELS[selectedLanguage]

  return selectedModel ? [selectedModel] : ['eng']
}


// Main OCR pipeline
async function runTesseractOcr(
  input: Buffer,
  _mimeType: string,
  selectedLanguage: string = 'auto'
): Promise<OcrResult> {
  const { buffer, steps } = await preprocessForOcr(input)

  const workerPath =
    `${process.cwd()}/node_modules/tesseract.js/src/worker-script/node/index.js`

  const langPath =
    process.env.TESSERACT_LANG_PATH ||
    'https://tessdata.projectnaptha.com/4.0.0'
    console.log('OCR AUTO-DETECT TEST STARTED')

  // Manual mode: use only the selected language.
  // Auto mode: test each supported language separately.
  const languagesToTry =
    selectedLanguage === 'auto'
      ? Object.keys(LANGUAGE_MODELS).filter((c) => c !== 'mr') // Marathi shares Devanagari with Hindi
      : [LANGUAGE_MODELS[selectedLanguage] ? selectedLanguage : 'en']

  let bestResult: {
    language: string
    text: string
    confidence: number
    score: number
  } | null = null

  for (const languageCode of languagesToTry) {
    const model = LANGUAGE_MODELS[languageCode]

    try {
      const worker = await createWorker(
        model,
        1,
        {
          workerPath,
          langPath,
        }
      )

      try {
        const result = await worker.recognize(buffer)
        const text = result.data.text.trim()

        if (!text) continue

        const scripts = detectScripts(text)

        const expectedPattern = SCRIPT_PATTERNS.find(
          (pattern) => pattern.code === languageCode
        )

        const matchingCharacters = expectedPattern
          ? (text.match(
              new RegExp(expectedPattern.re.source, 'gu')
            ) ?? []).length
          : 0

        const confidence = Math.max(
          0,
          Math.min(100, Math.round(result.data.confidence))
        )

        // Prefer results containing the expected writing script.
        const score = confidence
        console.log('AUTO OCR TEST:', languageCode, confidence, matchingCharacters, text)
        if (!bestResult || score > bestResult.score) {
          bestResult = {
            language: languageCode,
            text,
            confidence,
            score,
          }
        }
      } finally {
        await worker.terminate()
      }
    } catch (error) {
      console.error(
        `OCR failed for ${languageCode}:`,
        error
      )
    }
  }

  if (!bestResult) {
    throw new Error('OCR failed for all available language models.')
  }

  const text = bestResult.text
  const scripts = detectScripts(text)

  const language =
    selectedLanguage !== 'auto'
      ? bestResult.language
      : scripts.length > 1
        ? 'mixed'
        : bestResult.language

  const blocks = text
    .split(/\n+/)
    .filter((line) => line.trim().length > 0)
    .map((line) => ({
      text: line.trim(),
    }))

  return {
    text,
    language,
    confidence: bestResult.confidence,
    blocks,
    preprocessing: steps,
    detectedScripts: scripts,
  }
}



// ---- Vision-model OCR (primary) with Tesseract fallback ----
const OCR_PROMPT = `You are an OCR engine. Transcribe ALL text visible in this image exactly as written,
preserving line breaks and the original script (English, Hindi, Marathi, Tamil, Telugu, Kannada, Malayalam, Bengali,
Gujarati, Urdu etc.). Handle handwriting and decorative fonts. Do NOT translate, correct or add anything.
If there is no text, return an empty string.
Both Hindi and Marathi use Devanagari: label Marathi text "mr" (typical words: आहे, आणि, नाही, मध्ये, letter ळ) and Hindi text "hi" (typical words: है, और, नहीं, में).
Respond with ONLY this JSON:
{"text": "<transcribed text>", "language": "<en|hi|mr|ta|te|kn|ml|bn|gu|ur|mixed>", "confidence": <0-100>}`

// Hindi and Marathi share the Devanagari script, so decide by common words.
const MR_WORDS = new Set(['आहे','आहेत','आणि','नाही','नाहीत','होते','होता','होती','मध्ये','आम्ही','तुम्ही','चा','ची','चे','च्या','झाले','झाली','केले','केली','म्हणून','त्यांनी','आपण','काय','येथे'])
const HI_WORDS = new Set(['है','हैं','और','नहीं','में','का','की','के','को','से','था','थी','थे','यह','वह','लिए','कि','भी','पर','हम','आप','कर','रहा','रही'])

function marathiOrHindi(text: string, modelLang: string, userChoice: string): 'hi' | 'mr' {
  if (userChoice === 'mr' || userChoice === 'hi') return userChoice // explicit choice wins
  const words = text.split(/[\s,.;:!?()"'।॥\-–—|/\\]+/)
  let mr = text.includes('ळ') ? 1 : 0
  let hi = 0
  for (const w of words) {
    if (MR_WORDS.has(w)) mr++
    else if (HI_WORDS.has(w)) hi++
  }
  if (Math.abs(mr - hi) >= 2) return mr > hi ? 'mr' : 'hi'
  return modelLang === 'mr' ? 'mr' : 'hi'
}

// Pick ONE supported language code from the Unicode script (reliable), using the
// model's label / the user's choice only where scripts are shared.
const KNOWN_CODES = new Set(['en','hi','mr','ta','te','kn','ml','bn','gu','ur'])
function normalizeLanguage(
  scripts: { code: string; label: string }[],
  text: string,
  modelLang: string | undefined,
  userChoice: string
): string {
  const nonLatin = scripts.filter((s) => s.code !== 'en')
  const m = String(modelLang ?? '').toLowerCase().split(/[-_]/)[0]
  if (nonLatin.length > 1) return 'mixed'
  if (nonLatin.length === 1) {
    return nonLatin[0].code === 'hi' ? marathiOrHindi(text, m, userChoice) : nonLatin[0].code
  }
  return KNOWN_CODES.has(m) ? m : 'en'
}

export async function runOcr(
  input: Buffer,
  mimeType: string,
  selectedLanguage: string = 'auto'
): Promise<OcrResult> {
  try {
    // Downscale huge photos: faster upload, no accuracy loss for OCR.
    const img = await sharp(input).rotate()
      .resize({ width: 1600, withoutEnlargement: true })
      .jpeg({ quality: 90 }).toBuffer()
    const dataUrl = `data:image/jpeg;base64,${img.toString('base64')}`
    const hint =
      selectedLanguage !== 'auto'
        ? `\nThe text is expected to be in language code "${selectedLanguage}".`
        : ''
    const d = (await vlmImageAnalysis(dataUrl, OCR_PROMPT + hint)) as {
      text?: string; language?: string; confidence?: number
    }
    const text = String(d.text ?? '').trim()
    if (text) {
      const scripts = detectScripts(text)
      const conf = Math.max(0, Math.min(100, Math.round(Number(d.confidence) || 80)))
      return {
        text,
        language: normalizeLanguage(scripts, text, d.language, selectedLanguage),
        confidence: conf,
        blocks: text.split(/\n+/).filter((l) => l.trim()).map((l) => ({ text: l.trim() })),
        preprocessing: ['vision_model_ocr'],
        detectedScripts: scripts,
      }
    }
  } catch (e) {
    console.warn('Vision OCR unavailable, falling back to Tesseract:', e)
  }
  return runTesseractOcr(input, mimeType, selectedLanguage)
}
