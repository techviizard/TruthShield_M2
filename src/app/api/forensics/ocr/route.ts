import { NextRequest, NextResponse } from 'next/server'
import { runOcr } from '@/lib/engines/ocr'
import { db } from '@/lib/db'
import { recordAudit, clientIp } from '@/lib/engines/audit-logger'
import { fingerprint } from '@/lib/engines/integrity'

const MAX_BYTES = 20 * 1024 * 1024 // 20 MB

// Check the real file signature, not just the name/MIME the browser claims.
function isSupportedImage(b: Buffer): boolean {
  if (b.length < 12) return false
  const png = b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47
  const jpg = b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff
  const webp = b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP'
  const tiff =
    (b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2a && b[3] === 0x00) ||
    (b[0] === 0x4d && b[1] === 0x4d && b[2] === 0x00 && b[3] === 0x2a)
  return png || jpg || webp || tiff
}

export async function POST(req: NextRequest) {
  const start = Date.now()
  try {
    const formData = await req.formData()
    const file = formData.get('image') as File | null
    const selectedLanguage = String(formData.get('language') || 'auto')
    if (!file) return NextResponse.json({ error: 'image field required' }, { status: 400 })
    if (file.size > MAX_BYTES) {
      return NextResponse.json(
        { success: false, error: 'Image is too large. Maximum allowed size is 20 MB.' },
        { status: 413 }
      )
    }
const buf = Buffer.from(await file.arrayBuffer())
    if (!isSupportedImage(buf)) {
      return NextResponse.json(
        { success: false, error: 'Unsupported file. Please upload a PNG, JPG, JPEG, WebP or TIFF image.' },
        { status: 415 }
      )
    }

const result = await runOcr(
  buf,
  file.type || 'image/png',
  selectedLanguage
)
    const processingTime = Date.now() - start

    const evidence = await fingerprint(buf, {
      fileName: file.name,
      mimeType: file.type || 'image/png',
    })

    const media = await db.mediaUpload.create({
      data: {
        fileName: file.name,
        fileType: 'image',
        mimeType: file.type || 'image/png',
        fileSize: buf.length,
        sha256: evidence.sha256,
        perceptualHash: evidence.perceptualHash,
        metadata: JSON.stringify({
          language: result.language,
          detectedScripts: result.detectedScripts.map((s: { code: string }) => s.code),
          preprocessing: result.preprocessing,
        }),
        status: 'completed',
      },
    })

    // Persist the scan as an analysis report so it shows up in history/dashboards.
    const report = await db.analysisReport.create({
      data: {
        mediaUploadId: media.id,
        analysisType: 'ocr_scan',
        status: 'completed',
        results: JSON.stringify({
          language: result.language,
          detectedScripts: result.detectedScripts,
          characterCount: result.text.length,
          confidence: result.confidence,
          textPreview: result.text.slice(0, 160),
        }),
        trustScore: result.confidence,
        riskLevel: result.confidence >= 70 ? 'low' : result.confidence >= 40 ? 'medium' : 'high',
        aiModel: 'in-house-ocr',
        processingTime,
        explanation: result.text.slice(0, 400),
        confidence: result.confidence / 100,
      },
    })

    await recordAudit({
      action: 'evidence_ingested',
      resource: `media:${media.id}`,
      ipAddress: clientIp(req),
      details: {
        fileName: evidence.fileName,
        mimeType: evidence.mimeType,
        fileSize: evidence.fileSize,
        sha256: evidence.sha256,
        perceptualHash: evidence.perceptualHash,
        analysisType: 'ocr_scan',
      },
    })

    await recordAudit({
      action: 'analysis_completed',
      resource: `OCR Scan #${media.id.slice(-6).toUpperCase()}`,
      ipAddress: clientIp(req),
      details: {
        mediaId: media.id,
        language: result.language,
        confidence: result.confidence,
        charCount: result.text.length,
        summary: `OCR extracted ${result.text.length} chars in ${result.language} (${result.confidence}% confidence).`,
      },
    })

    return NextResponse.json({
      success: true,
      mediaId: media.id,
      reportId: report.id,
      evidence,
      ...result,
      processingTime,
    })
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : 'Failed' }, { status: 500 })
  }
}
