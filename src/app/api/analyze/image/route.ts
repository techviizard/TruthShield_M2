import { NextRequest, NextResponse } from 'next/server';
import {
  vlmImageAnalysis,
  bufferToDataUrl,
  getModelLabelSafe,
  type AnalysisResult,
} from '@/lib/ai';
import { db } from '@/lib/db';
import { appConfig } from '@/config/app.config';
import { writeFile, unlink } from 'fs/promises';
import path from 'path';
import { randomUUID } from 'crypto';
import { fingerprint } from '@/lib/engines/integrity';
import { recordAudit, clientIp } from '@/lib/engines/audit-logger';
import { analyzeImageForensics } from '@/lib/engines/image-verdict';
import {
  matchKnownHoaxImages,
  recordHoaxHit,
} from '@/lib/engines/hoax-match';
import { tmpdir } from 'os';
import { safeApiError } from '@/lib/api-error';

const ALLOWED_IMAGE_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/bmp',
  'image/tiff',
] as const;

const ALLOWED_IMAGE_EXTENSIONS = [
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.gif',
  '.bmp',
  '.tif',
  '.tiff',
] as const;

/**
 * Sanitize a user supplied filename before using it in a filesystem path.
 * The original filename can still be retained separately as evidence metadata.
 */
function sanitizeFileName(fileName: string): string {
  const baseName = path.basename(fileName);

  const sanitized = baseName
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/\.{2,}/g, '.')
    .slice(0, 120);

  return sanitized || 'upload';
}

/**
 * Validate the actual file signature.
 *
 * MIME type and filename extension are client-controlled values,
 * so they should not be trusted on their own.
 */
function hasValidImageSignature(
  buffer: Buffer,
  mimeType: string,
): boolean {
  if (buffer.length < 4) {
    return false;
  }

  // JPEG: FF D8 FF
  if (mimeType === 'image/jpeg') {
    return (
      buffer.length >= 3 &&
      buffer[0] === 0xff &&
      buffer[1] === 0xd8 &&
      buffer[2] === 0xff
    );
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (mimeType === 'image/png') {
    return (
      buffer.length >= 8 &&
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47 &&
      buffer[4] === 0x0d &&
      buffer[5] === 0x0a &&
      buffer[6] === 0x1a &&
      buffer[7] === 0x0a
    );
  }

  // WEBP: RIFF....WEBP
  if (mimeType === 'image/webp') {
    return (
      buffer.length >= 12 &&
      buffer.toString('ascii', 0, 4) === 'RIFF' &&
      buffer.toString('ascii', 8, 12) === 'WEBP'
    );
  }

  // GIF: GIF87a or GIF89a
  if (mimeType === 'image/gif') {
    if (buffer.length < 6) {
      return false;
    }

    const signature = buffer.toString('ascii', 0, 6);

    return signature === 'GIF87a' || signature === 'GIF89a';
  }

  // BMP: BM
  if (mimeType === 'image/bmp') {
    return (
      buffer.length >= 2 &&
      buffer[0] === 0x42 &&
      buffer[1] === 0x4d
    );
  }

  // TIFF: II 2A 00 or MM 00 2A
  if (mimeType === 'image/tiff') {
    return (
      buffer.length >= 4 &&
      (
        (
          buffer[0] === 0x49 &&
          buffer[1] === 0x49 &&
          buffer[2] === 0x2a &&
          buffer[3] === 0x00
        ) ||
        (
          buffer[0] === 0x4d &&
          buffer[1] === 0x4d &&
          buffer[2] === 0x00 &&
          buffer[3] === 0x2a
        )
      )
    );
  }

  return false;
}
interface SightengineResult {
  aiProb: number;
  deepfakeProb: number;
  topGenerator: { name: string; confidence: number } | null;
 
}

async function detectWithSightengine(
  imageBuffer: Buffer,
  fileName: string,
  mimeType: string,
  aiPayload: string | null,
): Promise<SightengineResult> {
  const apiUser = process.env.SIGHTENGINE_API_USER;
  const apiSecret = process.env.SIGHTENGINE_API_SECRET;
  if (!apiUser || !apiSecret) {
    throw new Error('Sightengine API credentials are missing in .env.local');
  }

  let uploadBuffer = imageBuffer;
  let uploadMime = mimeType || 'image/jpeg';
  if (imageBuffer.length > 11 * 1024 * 1024 && aiPayload?.includes(',')) {
    const [header, base64] = aiPayload.split(',');
    uploadBuffer = Buffer.from(base64, 'base64');
    uploadMime = header.match(/data:(.*?);/)?.[1] || 'image/jpeg';
  }

  const form = new FormData();
  form.append(
    'media',
    new Blob([new Uint8Array(uploadBuffer)], { type: uploadMime }),
    fileName,
  );
 form.append('models', 'genai,deepfake');
  form.append('api_user', apiUser);
  form.append('api_secret', apiSecret);

  const res = await fetch('https://api.sightengine.com/1.0/check.json', {
    method: 'POST',
    body: form,
  });
  const data = await res.json();

  if (!res.ok || data.status !== 'success') {
    throw new Error(data.error?.message || 'Sightengine detection failed');
  }

  const aiProb = typeof data.type?.ai_generated === 'number' ? data.type.ai_generated : 0;
  const deepfakeProb = typeof data.type?.deepfake === 'number' ? data.type.deepfake : 0;



  let topGenerator: { name: string; confidence: number } | null = null;
  const generators = data.type?.ai_generators as Record<string, number> | undefined;
  if (generators) {
    let bestName = '';
    let bestScore = 0;
    for (const [name, score] of Object.entries(generators)) {
      if (typeof score === 'number' && score > bestScore) {
        bestScore = score;
        bestName = name;
      }
    }
    if (bestName && bestScore >= 0.2) {
      topGenerator = {
        name: bestName.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
        confidence: Math.round(bestScore * 100),
      };
    }
  }

 return { aiProb, deepfakeProb, topGenerator,};
}
export async function POST(request: NextRequest) {
  const startTime = Date.now();
  
  try {
    const formData = await request.formData();
    const imageFile = formData.get('image') as File | null;
    const aiPayload = formData.get('aiPayload') as string | null; // The compressed string for OpenRouter

    if (!(imageFile instanceof File)) {
      return NextResponse.json(
        {
          error:
            'Image file is required. Use "image" as the form field name.',
        },
        { status: 400 },
      );
    }

    /*
     * Validate that the file is not empty.
     */
    if (imageFile.size <= 0) {
      return NextResponse.json(
        {
          error: 'The uploaded image is empty.',
        },
        { status: 400 },
      );
    }

    /*
     * Validate MIME type.
     *
     * This is only the first layer because MIME type is supplied
     * by the client and cannot be fully trusted.
     */
    if (!ALLOWED_IMAGE_TYPES.includes(
      imageFile.type as (typeof ALLOWED_IMAGE_TYPES)[number],
    )) {
      return NextResponse.json(
        {
          error: 'Unsupported image type.',
        },
        { status: 400 },
      );
    }

    /*
     * Validate file extension.
     */
    const fileExtension = path
      .extname(imageFile.name)
      .toLowerCase();

    if (!ALLOWED_IMAGE_EXTENSIONS.includes(
      fileExtension as (typeof ALLOWED_IMAGE_EXTENSIONS)[number],
    )) {
      return NextResponse.json(
        {
          error: 'Unsupported image file extension.',
        },
        { status: 400 },
      );
    }

    /*
     * Ensure the extension matches the MIME type.
     */
    const mimeToExtensions: Record<string, readonly string[]> = {
      'image/jpeg': ['.jpg', '.jpeg'],
      'image/png': ['.png'],
      'image/webp': ['.webp'],
      'image/gif': ['.gif'],
      'image/bmp': ['.bmp'],
      'image/tiff': ['.tif', '.tiff'],
    };

    const validExtensionsForMime = mimeToExtensions[imageFile.type];

    if (
      !validExtensionsForMime ||
      !validExtensionsForMime.includes(fileExtension)
    ) {
      return NextResponse.json(
        {
          error: 'Image file type and extension do not match.',
        },
        { status: 400 },
      );
    }

    /*
     * Validate file size using the centralized application config.
     *
     * Do not keep another hard-coded image-size limit here.
     */
    const maxImageMB = appConfig.limits.maxImageUploadMB;
    const maxImageBytes = maxImageMB * 1024 * 1024;

    if (imageFile.size > maxImageBytes) {
      return NextResponse.json(
        {
          error: `Image file size exceeds maximum of ${maxImageMB}MB.`,
        },
        { status: 400 },
      );
    }

    /*
     * Read the uploaded file into memory.
     */
    const imageBuffer = Buffer.from(
      await imageFile.arrayBuffer(),
    );

    /*
     * Validate the actual binary signature.
     *
     * This prevents a user from simply changing a file extension
     * or MIME type and bypassing the upload validation.
     */
    if (!hasValidImageSignature(imageBuffer, imageFile.type)) {
      return NextResponse.json(
        {
          error:
            'The uploaded file does not match the declared image type.',
        },
        { status: 400 },
      );
    }

    /*
     * Fingerprint before anything touches the bytes.
     * This value is used in the custody record and report.
     */
    const evidence = await fingerprint(imageBuffer, {
      fileName: imageFile.name,
      mimeType: imageFile.type,
    });

    /*
     * Never use the raw user supplied filename directly in a filesystem path.
     */
    const safeFileName = sanitizeFileName(imageFile.name);

    const tempFileName = `image-${randomUUID()}-${safeFileName}`;
    const tempFilePath = path.join(tmpdir(), tempFileName);

    await writeFile(tempFilePath, imageBuffer);

    try {
      /*
       * Convert image to base64 data URL for VLM.
       */
     const dataUrl = bufferToDataUrl(imageBuffer, imageFile.type);

      // 1. Run in-house pixel forensics + Hoax registry check
      const forensics = await analyzeImageForensics(imageBuffer);

      const hoaxMatches = evidence.perceptualHash
        ? await matchKnownHoaxImages(evidence.perceptualHash)
        : [];

      for (const match of hoaxMatches) {
        await recordHoaxHit(match.id);
      }

      // 2. Run REAL pixel-based AI & deepfake detection (Sightengine)
      const seResult = await detectWithSightengine(
        imageBuffer,
        imageFile.name,
        imageFile.type,
        aiPayload,
      );

      const aiPercent = Math.round(seResult.aiProb * 100);
      const deepfakePercent = Math.round(seResult.deepfakeProb * 100);
      const maxManipPercent = Math.max(aiPercent, deepfakePercent);

      // Combine Sightengine generator detection with metadata hints
      const detectedGenerator =
        seResult.topGenerator?.name ||
        (forensics.provenance.generatorHints?.length
          ? forensics.provenance.generatorHints[0]
          : null);

      // 3. Calibrated scoring: Fake = 0, Real = 100, Edited = proportional
      let finalTrustScore: number;
      let finalRiskLevel: AnalysisResult['riskLevel'];
      let overallAssessment: string;

     if (hoaxMatches.length > 0 || maxManipPercent >= 75) {
        finalTrustScore = 0;
        finalRiskLevel = 'critical';
        overallAssessment = hoaxMatches.length > 0 ? 'likely_manipulated' : 'likely_ai_generated';
      } else if (
        maxManipPercent <= 15 && forensics.manipulationScore < 75
      ) {
        finalTrustScore = 100;
        finalRiskLevel = 'low';
        overallAssessment = 'authentic';
      } else {
        const penalty = Math.round(
          maxManipPercent * 0.65 + forensics.manipulationScore * 0.35,
        );
        finalTrustScore = Math.max(10, Math.min(80, 100 - penalty));
        finalRiskLevel =
          finalTrustScore <= 30 ? 'critical' : finalTrustScore <= 55 ? 'high' : 'medium';
        overallAssessment = 'likely_manipulated';
      }

      // 4. Ask OpenRouter ONLY to explain the measured results (NOT guess scores)
      const systemPrompt = `You are a digital image forensics analyst. You are given REAL measured detector outputs. Do NOT invent or change percentages. Respond ONLY with valid JSON:
{
  "explanation": "<2-3 clear sentences explaining why the image scored ${finalTrustScore}/100>",
  "recommendations": ["<actionable step 1>", "<actionable step 2>", "<actionable step 3>"],
  "forensicFindings": {
    "lightingConsistency": "<consistent|inconsistent|partially_consistent>",
    "noisePatternAnalysis": "<uniform|irregular|suspicious>",
    "edgeAnalysis": "<natural|artificial|mixed>",
    "textureConsistency": "<consistent|inconsistent>"
  }
}`;

      const userPrompt = `Measured evidence:
- Final Trust Score: ${finalTrustScore}/100 (${overallAssessment})
- AI-Generated Probability: ${aiPercent}%
- Deepfake Probability: ${deepfakePercent}%
- Detected Generator: ${detectedGenerator ?? 'None'}
- In-house Forensic Score: ${forensics.trustScore}/100 (${forensics.elaRegions?.length ?? 0} ELA suspect regions)
- Camera EXIF Present: ${forensics.provenance.hasExif ? 'Yes' : 'No'}
- C2PA Content Credentials: ${forensics.provenance.c2paPresent ? 'Yes' : 'No'}
- Known Hoax Matches: ${hoaxMatches.length}`;

      let vlmData: Record<string, unknown> = {};
      let usedFallback = false;

      try {
        vlmData = await vlmImageAnalysis(
          aiPayload || dataUrl,
          `${systemPrompt}\n\n${userPrompt}`,
        );
      } catch (vlmError) {
        usedFallback = true;
        console.warn('OpenRouter summary unavailable, using deterministic summary:', vlmError);
      }

      const processingTime = Date.now() - startTime;

      const flags: string[] = [];
      if (aiPercent >= 75) flags.push('ai_generated');
      if (deepfakePercent >= 50) flags.push('face_manipulation');
      if (hoaxMatches.length > 0) flags.push('known_hoax_match');
     if (finalTrustScore < 100 && (forensics.elaRegions?.length ?? 0) > 3) {
  flags.push('compression_artifact');
} 
      if (detectedGenerator) flags.push(`generator:${detectedGenerator.toLowerCase().replace(/\s+/g, '_')}`);

      const manipulationIndicators: string[] = [];
      if (aiPercent >= 20) manipulationIndicators.push(`AI Generated (${aiPercent}%)`);
      if (deepfakePercent >= 20) manipulationIndicators.push(`Deepfake Face Manipulation (${deepfakePercent}%)`);
      if (seResult.topGenerator) {
        manipulationIndicators.push(
          `Source Generator: ${seResult.topGenerator.name} (${seResult.topGenerator.confidence}%)`,
        );
      }
      if (hoaxMatches.length > 0) manipulationIndicators.push('Matched Known Hoax Registry');

      const fallbackExplanation =
        finalTrustScore === 100
          ? `Authentic image verified: AI generation probability is ${aiPercent}% and pixel noise/compression patterns are consistent.`
          : finalTrustScore === 0
            ? `High-confidence manipulation detected (${maxManipPercent}% AI/synthetic probability${detectedGenerator ? `, likely ${detectedGenerator}` : ''}).`
            : `Partial manipulation or recompression anomalies detected across ${forensics.elaRegions?.length ?? 0} suspect regions.`;

      const result: AnalysisResult = {
        trustScore: finalTrustScore,
        riskLevel: finalRiskLevel,
        flags,
        explanation:
          typeof vlmData.explanation === 'string' && vlmData.explanation.trim()
            ? vlmData.explanation
            : fallbackExplanation,
        confidence: finalTrustScore === 0 || finalTrustScore === 100 ? 0.95 : 0.78,
        recommendations:
          Array.isArray(vlmData.recommendations) && vlmData.recommendations.length > 0
            ? (vlmData.recommendations as string[])
            : [
                finalTrustScore === 0
                  ? 'Do not publish or trust this image without original camera source verification.'
                  : 'Verify context and original source URL before sharing.',
                'Inspect highlighted ELA regions for localized edits.',
              ],
        details: {
          aiGenerationProbability: aiPercent,
          deepfakeProbability: deepfakePercent,
          detectedGenerator:
            seResult.topGenerator ||
            (detectedGenerator ? { name: detectedGenerator, confidence: aiPercent } : null),
          manipulationIndicators,
          forensicFindings:
            (vlmData.forensicFindings as Record<string, unknown>) || {
              lightingConsistency: finalTrustScore === 100 ? 'consistent' : 'inconsistent',
              noisePatternAnalysis: finalTrustScore === 100 ? 'uniform' : 'suspicious',
              edgeAnalysis: finalTrustScore === 100 ? 'natural' : 'artificial',
              textureConsistency: finalTrustScore === 100 ? 'consistent' : 'inconsistent',
            },
          metadataAnalysis: {
            hasMetadata: forensics.provenance.hasExif,
            anomalies: forensics.provenance.hasExif ? [] : ['EXIF metadata absent'],
            editingSoftware: forensics.provenance.editingSoftware ?? null,
          },
          overallAssessment,
          forensics: {
            manipulationScore: forensics.manipulationScore,
            trustScore: forensics.trustScore,
            riskLevel: forensics.riskLevel,
            signals: forensics.signals,
            explanation: forensics.explanation,
            ela: forensics.ela,
            elaOverlay: forensics.elaOverlay,
            elaRegions: forensics.elaRegions,
            noise: forensics.noise,
            edges: forensics.edges,
            spectral: forensics.spectral,
          },
          provenance: forensics.provenance,
          knownHoaxMatches: hoaxMatches,
          detectorBreakdown: {
            model: {
              trustScore: 100 - maxManipPercent,
              label: 'sightengine-genai',
            },
            forensicTrustScore: forensics.trustScore,
            agreement:
              Math.abs(100 - maxManipPercent - forensics.trustScore) <= 20
                ? 'agree'
                : 'partial',
            scoreGap: Math.round(Math.abs(100 - maxManipPercent - forensics.trustScore)),
          },
        },
      };

      const mediaUpload = await db.mediaUpload.create({
        data: {
          fileName: imageFile.name,
          fileType: 'image',
          mimeType: imageFile.type,
          fileSize: imageFile.size,
          storagePath: tempFilePath,
          status: 'completed',
          sha256: evidence.sha256,
          perceptualHash: evidence.perceptualHash,
          metadata: JSON.stringify({
            hasExif: forensics.provenance.hasExif,
            c2paPresent: forensics.provenance.c2paPresent,
            editingSoftware: forensics.provenance.editingSoftware,
            cameraMake: forensics.provenance.cameraMake,
            generatorHints: forensics.provenance.generatorHints,
          }),
        },
      });

      await recordAudit({
        action: 'evidence_ingested',
        resource: `media:${mediaUpload.id}`,
        ipAddress: clientIp(request),
        details: {
          fileName: evidence.fileName,
          mimeType: evidence.mimeType,
          fileSize: evidence.fileSize,
          sha256: evidence.sha256,
          perceptualHash: evidence.perceptualHash,
          analysisType: 'image_forensics',
        },
      });

      const report = await db.analysisReport.create({
        data: {
          mediaUploadId: mediaUpload.id,
          analysisType: 'image_forensics',
          status: 'completed',
          results: JSON.stringify(result),
          trustScore: result.trustScore,
          riskLevel: result.riskLevel,
          aiModel: usedFallback ? 'sightengine:genai+in-house' : `sightengine:genai+${getModelLabelSafe()}`,
          processingTime,
          explanation: result.explanation,
          confidence: result.confidence,
          flags: JSON.stringify(result.flags),
          recommendations: JSON.stringify(result.recommendations),
        },
      });

      return NextResponse.json({
        success: true,
        reportId: report.id,
        mediaUploadId: mediaUpload.id,
        evidence,
        analysis: result,
        processingTime,
      });
    } finally {
      /*
       * Always remove temporary file after processing.
       */
      try {
        await unlink(tempFilePath);
      } catch {
        /*
         * Ignore cleanup errors.
         */
      }
    }
  } catch (error) {
    /*
     * Detailed error is logged server-side by safeApiError().
     * The client receives only a generic error + requestId.
     */
    return safeApiError(
      error,
      'Image analysis',
      500,
    );
  }
}
