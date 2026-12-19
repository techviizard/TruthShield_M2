
import { NextRequest, NextResponse } from 'next/server'
import { chatCompletion } from '@/lib/ai'
import { isAIConfigured } from '@/lib/ai/config'

const NAMES: Record<string, string> = {
  en: 'English',
  te: 'Telugu',
  hi: 'Hindi',
  ta: 'Tamil',
  kn: 'Kannada',
  ml: 'Malayalam',
  bn: 'Bengali',
  gu: 'Gujarati',
  pa: 'Punjabi',
  ur: 'Urdu',
  mr: 'Marathi',
}

// Accept codes ("te", "te-IN"), names ("Telugu") and unknowns ("mixed", "auto")
function resolveSource(raw: unknown): string | null {
  const v = String(raw ?? '').trim().toLowerCase()
  const base = v.split(/[-_]/)[0]
  if (NAMES[base]) return base
  const byName = Object.entries(NAMES).find(([, n]) => n.toLowerCase() === v)
  return byName ? byName[0] : null
}

export async function POST(request: NextRequest) {
  try {
    const { text, language } = await request.json()

    if (typeof text !== 'string' || !text.trim()) {
      return NextResponse.json(
        { error: 'Text is required' },
        { status: 400 }
      )
    }

    if (text.length > 5000) {
      return NextResponse.json(
        { error: 'Text is too long (max 5000 characters)' },
        { status: 400 }
      )
    }

    if (!isAIConfigured()) {
      return NextResponse.json(
        { error: 'No AI provider configured. Check AI_PROVIDER and AI_API_KEY in .env.local' },
        { status: 503 }
      )
    }

    const code = resolveSource(language)

    if (code === 'en') {
      return NextResponse.json({ translation: text.trim() })
    }

    // Unknown / mixed source: let the model detect the language itself.
    const from = code ? NAMES[code] : 'the original language (detect it automatically; it may be mixed)'

    const translation = await chatCompletion([
      {
        role: 'system',
        content: `You are an accurate translator. Translate the provided OCR text from ${from} into natural English. The text may contain OCR recognition errors. Preserve the original meaning and names. Return only the English translation without explanations or notes.`,
      },
      {
        role: 'user',
        content: text,
      },
    ])

    if (!translation || !translation.trim()) {
      throw new Error('The AI provider returned an empty translation')
    }

    return NextResponse.json({
      translation: translation.trim(),
    })
  } catch (error) {
    console.error('OCR translate error:', error)

    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? error.message
            : 'Translation failed',
      },
      { status: 500 }
    )
  }
}
