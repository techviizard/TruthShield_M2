import { NextRequest, NextResponse } from 'next/server';
import {
  vlmVideoAnalysis,
  vlmImageAnalysis,
  structuredLLMAnalysis,
  bufferToDataUrl,
  getModelLabelSafe,
  type AnalysisResult,
} from '@/lib/ai';
import { db } from '@/lib/db';
import { appConfig } from '@/config/app.config';
import { writeFile, unlink } from 'fs/promises';
import path from 'path';
import os from 'os';
import { randomUUID } from 'crypto';
import { fingerprint, type EvidenceFingerprint } from '@/lib/engines/integrity';
import { recordAudit, clientIp } from '@/lib/engines/audit-logger';

// ─────────────────────────────────────────────────────────────────────
// Sightengine-on-frames support (added).
//
// The browser cuts a few still frames out of the video (frame_0, frame_1, ...)
// and uploads them next to the video. Each frame goes through the SAME
// Sightengine image check the Image tab uses (genai + deepfake). The main AI
// (whatever AI_PROVIDER is set to) only EXPLAINS the measured numbers.
//
// If there are no frames, Sightengine is not configured, or every Sightengine
// call fails, the route runs the ORIGINAL main-AI-only analysis below,
// unchanged.
// ─────────────────────────────────────────────────────────────────────

const MAX_FRAMES = 8;
const MAX_FRAME_BYTES = 8 * 1024 * 1024;

interface FrameInput {
  buffer: Buffer;
  name: string;
  mime: string;
}

interface FrameDetection {
  index: number;
  aiProb: number; // 0-1
  deepfakeProb: number; // 0-1
  generator: { name: string; confidence: number } | null;
}

async function detectFrameWithSightengine(
  frame: FrameInput,
  index: number,
): Promise<FrameDetection> {
  const apiUser = process.env.SIGHTENGINE_API_USER;
  const apiSecret = process.env.SIGHTENGINE_API_SECRET;
  if (!apiUser || !apiSecret) {
    throw new Error('Sightengine API credentials are missing in .env.local');
  }

  const form = new FormData();
  form.append('media', new Blob([new Uint8Array(frame.buffer)], { type: frame.mime }), frame.name);
  form.append('models', 'genai,deepfake');
  form.append('api_user', apiUser);
  form.append('api_secret', apiSecret);

  const res = await fetch('https://api.sightengine.com/1.0/check.json', {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(30000),
  });
  const data = await res.json();

  if (!res.ok || data.status !== 'success') {
    throw new Error(data.error?.message || 'Sightengine detection failed');
  }

  const aiProb = typeof data.type?.ai_generated === 'number' ? data.type.ai_generated : 0;
  const deepfakeProb = typeof data.type?.deepfake === 'number' ? data.type.deepfake : 0;

  let generator: FrameDetection['generator'] = null;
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
      generator = {
        name: bestName.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
        confidence: Math.round(bestScore * 100),
      };
    }
  }

  return { index, aiProb, deepfakeProb, generator };
}

/** Runs every frame through Sightengine. Returns null if nothing usable came back. */
async function detectFramesWithSightengine(frames: FrameInput[]): Promise<FrameDetection[] | null> {
  if (frames.length === 0) return null;
  if (!process.env.SIGHTENGINE_API_USER || !process.env.SIGHTENGINE_API_SECRET) {
    console.warn('Sightengine credentials missing - video will use the main AI only.');
    return null;
  }

  const settled = await Promise.allSettled(
    frames.map((f, i) => detectFrameWithSightengine(f, i)),
  );

  const ok: FrameDetection[] = [];
  for (const s of settled) {
    if (s.status === 'fulfilled') ok.push(s.value);
    else console.warn('Sightengine frame check failed:', s.reason);
  }
  return ok.length > 0 ? ok : null;
}

/** Turns the per-frame Sightengine numbers into the same kind of verdict the image route gives. */
function buildSightengineResult(dets: FrameDetection[], framesRequested: number) {
  const aiPct = dets.map((d) => Math.round(d.aiProb * 100));
  const dfPct = dets.map((d) => Math.round(d.deepfakeProb * 100));
  const worstPerFrame = dets.map((_, i) => Math.max(aiPct[i], dfPct[i]));

  const avg = (xs: number[]) => Math.round(xs.reduce((a, b) => a + b, 0) / xs.length);
  const peakAi = Math.max(...aiPct);
  const peakDf = Math.max(...dfPct);
  const meanAi = avg(aiPct);
  const meanDf = avg(dfPct);

  // One odd frame should not decide the verdict, and a single clean frame should not hide
  // a fake one: blend the worst frame with the average.
  const effective = Math.round(0.5 * Math.max(...worstPerFrame) + 0.5 * avg(worstPerFrame));

  // Same calibration as the image route: fake = 0, real = 100, edited = proportional.
  let trustScore: number;
  let riskLevel: AnalysisResult['riskLevel'];
  let overallAssessment: string;
  if (effective >= 75) {
    trustScore = 0;
    riskLevel = 'critical';
    overallAssessment = 'likely_deepfake';
  } else if (effective <= 15) {
    trustScore = 100;
    riskLevel = 'low';
    overallAssessment = 'authentic';
  } else {
    trustScore = Math.max(10, Math.min(80, 100 - effective));
    riskLevel = trustScore <= 30 ? 'critical' : trustScore <= 55 ? 'high' : 'medium';
    overallAssessment = 'likely_manipulated';
  }

  // Most confident generator across frames.
  let generator: FrameDetection['generator'] = null;
  for (const d of dets) {
    if (d.generator && (!generator || d.generator.confidence > generator.confidence)) {
      generator = d.generator;
    }
  }

  const flags: string[] = [];
  if (peakAi >= 50) flags.push('ai_generated_content');
  if (peakDf >= 50) flags.push('face_manipulation');

  const indicators = [
    `AI-generated probability: peak ${peakAi}%, average ${meanAi}% across ${dets.length} sampled frames`,
    `Deepfake probability: peak ${peakDf}%, average ${meanDf}% across ${dets.length} sampled frames`,
  ];
  if (generator) {
    indicators.push(`Most likely generator: ${generator.name} (${generator.confidence}%)`);
  }

  const confidence = Math.min(0.9, 0.5 + 0.07 * dets.length);

  return {
    trustScore,
    riskLevel,
    overallAssessment,
    effective,
    peakAi,
    peakDf,
    meanAi,
    meanDf,
    generator,
    flags,
    indicators,
    confidence,
    framesAnalyzed: dets.length,
    framesRequested,
    perFrame: dets.map((d, i) => ({ frame: d.index, aiPercent: aiPct[i], deepfakePercent: dfPct[i] })),
  };
}

function deterministicSummary(s: ReturnType<typeof buildSightengineResult>) {
  const verdict =
    s.overallAssessment === 'likely_deepfake'
      ? 'The detector flags this video as very likely AI-generated or manipulated.'
      : s.overallAssessment === 'authentic'
        ? 'The detector found no meaningful sign of AI generation or manipulation.'
        : 'The detector found some signs of AI generation or manipulation, so treat this video with caution.';
  const explanation =
    `Sightengine analysed ${s.framesAnalyzed} sampled frames. AI-generated probability peaked at ` +
    `${s.peakAi}% (average ${s.meanAi}%) and deepfake probability peaked at ${s.peakDf}% ` +
    `(average ${s.meanDf}%). ${verdict}`;
  const recommendations =
    s.overallAssessment === 'authentic'
      ? ['Still check where the video came from before sharing it.', 'Look for the original upload or an official source.']
      : [
          'Do not share this video until its source is verified.',
          'Find the original upload and compare it with this copy.',
          'Cross-check the claims in the video with trusted news sources.',
        ];
  return { explanation, recommendations };
}

export async function POST(request: NextRequest) {
  const startTime = Date.now();
  let evidence: EvidenceFingerprint | null = null;

  try {
    const contentType = request.headers.get('content-type') || '';

    let videoUrl: string | null = null;
    let videoFile: File | null = null;
    let tempFilePath: string | null = null;
    const frames: FrameInput[] = [];

    // Handle different input methods
    if (contentType.includes('multipart/form-data')) {
      const formData = await request.formData();
      const file = formData.get('video') as File | null;
      const url = formData.get('url') as string | null;

      if (file) {
        videoFile = file;
      } else if (url) {
        videoUrl = url;
      }

      // Optional still frames captured in the browser (frame_0, frame_1, ...).
      for (const [key, value] of formData.entries()) {
        if (frames.length >= MAX_FRAMES) break;
        if (!/^frame_\d+$/.test(key) || typeof value === 'string') continue;
        if (value.size === 0 || value.size > MAX_FRAME_BYTES) continue;
        if (value.type && !value.type.startsWith('image/')) continue;
        frames.push({
          buffer: Buffer.from(await value.arrayBuffer()),
          name: value.name || `frame_${frames.length}.jpg`,
          mime: value.type || 'image/jpeg',
        });
      }
    } else {
      const body = await request.json();
      if (body.url) {
        videoUrl = body.url;
      }
    }

    if (!videoFile && !videoUrl) {
      return NextResponse.json(
        { error: 'Either a video file (form field "video") or a video URL (field "url") is required.' },
        { status: 400 }
      );
    }

    // Validate video file if uploaded
    if (videoFile) {
      const allowedTypes = ['video/mp4', 'video/avi', 'video/mov', 'video/quicktime', 'video/x-msvideo', 'video/webm', 'video/x-matroska'];
      if (!allowedTypes.includes(videoFile.type)) {
        return NextResponse.json(
          { error: `Unsupported video type: ${videoFile.type}. Supported types: ${allowedTypes.join(', ')}` },
          { status: 400 }
        );
      }

      // Validate file size (limit from central config)
      const maxVideoMB = appConfig.limits.maxVideoUploadMB;
      if (videoFile.size > maxVideoMB * 1024 * 1024) {
        return NextResponse.json(
          { error: `Video file size exceeds maximum of ${maxVideoMB}MB` },
          { status: 400 }
        );
      }

      if (videoFile.size === 0) {
        return NextResponse.json(
          { error: 'Uploaded video file is empty.' },
          { status: 400 }
        );
      }
    }

    const systemPrompt = `You are an expert video deepfake detection and digital forensics analyst. You specialize in analyzing videos for signs of AI manipulation and deepfake creation. You have deep expertise in:

- Detecting face manipulation and deepfake indicators (face swapping, lip-sync manipulation, expression transfer)
- Identifying temporal inconsistencies between frames (flickering, unnatural transitions)
- - Analyzing visual signs of manipulation from sampled frames alone (this model is not given audio, so audio-visual sync is assessed separately with real signal analysis, not by this prompt)
- Detecting blink irregularities and unnatural eye movements
- Identifying compression artifacts that may indicate manipulation
- Evaluating skin texture consistency and blending artifacts
- Detecting GAN-generated video content
- Analyzing head pose and facial landmark consistency

You MUST respond in strict JSON format with the following structure:
{
  "trustScore": <number 0-100, where 100 = authentic video, 0 = definitely deepfake/manipulated>,
  "riskLevel": "<low|medium|high|critical>",
  "flags": [<array of detected issues like "face_manipulation", "temporal_inconsistency", "audio_visual_desync", "blink_irregularity", "compression_artifact", "skin_blending_artifact", "unnatural_movement", "lighting_inconsistency", "gan_artifact", "head_pose_anomaly", "lip_sync_anomaly">],
  "explanation": "<detailed explanation of the forensic analysis>",
  "confidence": <number 0-1, how confident you are in this analysis>,
  "recommendations": [<array of actionable recommendations>],
  "details": {
    "deepfakeProbability": <number 0-100>,
    "faceAnalysis": {
      "facesDetected": <number>,
      "detectionConfidence": <number 0-100, how confident you are in this face detection based on frame clarity, resolution, and how visible faces are>
      "manipulationIndicators": [<list — your visual impression from the sampled still frames only, not a tracked measurement>],
      "blinkPattern": "<natural|irregular|absent — your visual impression, not a frame-by-frame blink-tracking measurement>",
      "eyeMovementConsistency": "<consistent|inconsistent — your visual impression, not a tracked measurement>"
    },
    "temporalAnalysis": {
      "frameConsistency": "<consistent|irregular|suspicious>",
      "flickeringDetected": <boolean>,
      "unnaturalTransitions": <number>
    },
    "overallAssessment": "<authentic|likely_manipulated|likely_deepfake|uncertain>"
  }
}

IMPORTANT: Respond ONLY with valid JSON. No additional text or explanation outside the JSON.`;

    const userPrompt = `Perform a comprehensive deepfake detection analysis of this video. Examine faces, temporal consistency, audio-visual synchronization, and look for any signs of AI manipulation or deepfake creation.`;

    let analysisResult: Record<string, unknown> = {};
    let result: AnalysisResult | null = null;
    let aiModelLabel = '';
    let engine: 'sightengine' | 'ai-only' = 'ai-only';
    let framesAnalyzed = 0;

    // Original main-AI-only analysis (unchanged behaviour). Used whenever Sightengine
    // is not available for this request.
    const runMainAiOnly = async (videoBuffer: Buffer | null) => {
      if (videoFile && videoBuffer) {
        // For uploaded video, we'll use VLM with the video content
        // Convert to base64 data URL for the VLM
        const videoBase64 = videoBuffer.toString('base64');
        const dataUrl = `data:${videoFile.type};base64,${videoBase64}`;
        try {
          // Use VLM with image_url (for frame extraction from video)
          analysisResult = await vlmImageAnalysis(
            dataUrl,
            `${systemPrompt}\n\n${userPrompt}`
          );
        } catch (wholeVideoError) {
          // Last resort: some providers reject a video as an "image". If we have real
          // frames, analyse the middle one instead of failing the whole request.
          if (frames.length === 0) throw wholeVideoError;
          console.warn('Whole-video AI analysis failed, retrying with a single frame:', wholeVideoError);
          const mid = frames[Math.floor(frames.length / 2)];
          analysisResult = await vlmImageAnalysis(
            bufferToDataUrl(mid.buffer, mid.mime),
            `${systemPrompt}\n\n${userPrompt}`
          );
        }
      } else if (videoUrl) {
        // For URL, pass directly to VLM with video_url content type
        analysisResult = await vlmVideoAnalysis(
          videoUrl,
          `${systemPrompt}\n\n${userPrompt}`
        );
      } else {
        throw new Error('No video source provided');
      }
    };

    if (videoFile) {
      // Save video temporarily and analyze
      const videoBuffer = Buffer.from(await videoFile.arrayBuffer());
      evidence = await fingerprint(videoBuffer, {
        fileName: videoFile.name,
        mimeType: videoFile.type,
      });
      tempFilePath = path.join(os.tmpdir(), `video-${randomUUID()}-${videoFile.name}`);
      await writeFile(tempFilePath, videoBuffer);

      try {
        // 1. Preferred: Sightengine on the sampled frames.
        const detections = await detectFramesWithSightengine(frames);

        if (detections) {
          const s = buildSightengineResult(detections, frames.length);

          // 2. The main AI (any provider) only EXPLAINS the measured numbers.
          let explanation = '';
          let recommendations: string[] = [];
          let aiExplained = false;
          try {
            const explainSystem = `You are a video forensics analyst. You are given REAL measured detector outputs. Do NOT invent or change any numbers. Respond ONLY with valid JSON:
{
  "explanation": "<2-3 clear sentences explaining why the video scored ${s.trustScore}/100>",
  "recommendations": ["<actionable step 1>", "<actionable step 2>", "<actionable step 3>"]
}`;
            const explainUser = `Measured evidence (from ${s.framesAnalyzed} sampled frames):
- Final Trust Score: ${s.trustScore}/100 (${s.overallAssessment})
- AI-Generated Probability: peak ${s.peakAi}%, average ${s.meanAi}%
- Deepfake Probability: peak ${s.peakDf}%, average ${s.meanDf}%
- Detected Generator: ${s.generator ? `${s.generator.name} (${s.generator.confidence}%)` : 'None'}`;
            const ai = await structuredLLMAnalysis(explainSystem, explainUser);
            if (typeof ai.explanation === 'string' && ai.explanation.trim()) {
              explanation = ai.explanation.trim();
              recommendations = Array.isArray(ai.recommendations)
                ? ai.recommendations.filter((r): r is string => typeof r === 'string').slice(0, 5)
                : [];
              aiExplained = true;
            }
          } catch (explainError) {
            console.warn('AI explanation unavailable, using built-in summary:', explainError);
          }
          if (!aiExplained || recommendations.length === 0) {
            const fb = deterministicSummary(s);
            if (!aiExplained) explanation = fb.explanation;
            if (recommendations.length === 0) recommendations = fb.recommendations;
          }

          result = {
            trustScore: s.trustScore,
            riskLevel: s.riskLevel,
            flags: s.flags,
            explanation,
            confidence: s.confidence,
            recommendations,
            details: {
              deepfakeProbability: s.effective,
              aiGeneratedProbability: s.meanAi,
              faceAnalysis: { manipulationIndicators: s.indicators },
              overallAssessment: s.overallAssessment,
              sightengine: {
                framesRequested: s.framesRequested,
                framesAnalyzed: s.framesAnalyzed,
                peakAiPercent: s.peakAi,
                meanAiPercent: s.meanAi,
                peakDeepfakePercent: s.peakDf,
                meanDeepfakePercent: s.meanDf,
                perFrame: s.perFrame,
                topGenerator: s.generator,
              },
            },
          };
          engine = 'sightengine';
          framesAnalyzed = s.framesAnalyzed;
          aiModelLabel = aiExplained
            ? `sightengine:genai+${getModelLabelSafe()}`
            : 'sightengine:genai+deterministic';
        } else {
          // Sightengine not usable for this request -> original behaviour.
          await runMainAiOnly(videoBuffer);
        }
      } finally {
        // Clean up temp file
        try {
          await unlink(tempFilePath);
        } catch {
          // Ignore cleanup errors
        }
      }
    } else if (videoUrl) {
      // URL sources have no local frames, so they use the main AI exactly as before.
      await runMainAiOnly(null);
    } else {
      return NextResponse.json(
        { error: 'No video source provided' },
        { status: 400 }
      );
    }

    const processingTime = Date.now() - startTime;

    // Ensure the result has all required fields with defaults
    if (!result) {
      result = {
        trustScore: typeof analysisResult.trustScore === 'number'
          ? Math.max(0, Math.min(100, analysisResult.trustScore))
          : 50,
        riskLevel: ['low', 'medium', 'high', 'critical'].includes(analysisResult.riskLevel as string)
          ? (analysisResult.riskLevel as AnalysisResult['riskLevel'])
          : 'medium',
        flags: Array.isArray(analysisResult.flags) ? analysisResult.flags : [],
        explanation: typeof analysisResult.explanation === 'string'
          ? analysisResult.explanation
          : 'Analysis completed',
        confidence: typeof analysisResult.confidence === 'number'
          ? Math.max(0, Math.min(1, analysisResult.confidence))
          : 0.5,
        recommendations: Array.isArray(analysisResult.recommendations)
          ? analysisResult.recommendations
          : [],
        details: (analysisResult.details as Record<string, unknown>) || {},
      };
      aiModelLabel = getModelLabelSafe();
    }
    const finalResult: AnalysisResult = result;

    // Create a MediaUpload record
    const mediaUpload = await db.mediaUpload.create({
      data: {
        fileName: videoFile ? videoFile.name : `video-url-${Date.now()}`,
        fileType: 'video',
        mimeType: videoFile ? videoFile.type : 'video/unknown',
        fileSize: videoFile ? videoFile.size : 0,
        storagePath: videoUrl || tempFilePath,
        metadata: JSON.stringify({
          sourceType: videoFile ? 'upload' : 'url',
          url: videoUrl,
          engine,
          framesAnalyzed,
        }),
        status: 'completed',
        sha256: evidence?.sha256 ?? null,
        perceptualHash: evidence?.perceptualHash ?? null,
      },
    });

    await recordAudit({
      action: 'evidence_ingested',
      resource: `media:${mediaUpload.id}`,
      ipAddress: clientIp(request),
      details: {
        fileName: mediaUpload.fileName,
        mimeType: mediaUpload.mimeType,
        fileSize: mediaUpload.fileSize,
        // A URL source has no local bytes to hash - recorded as such rather than faked.
        sha256: evidence?.sha256 ?? null,
        sourceType: videoFile ? 'upload' : 'url',
        sourceUrl: videoUrl,
        analysisType: 'video_deepfake',
        engine,
      },
    });

    // Create an AnalysisReport record
    const report = await db.analysisReport.create({
      data: {
        mediaUploadId: mediaUpload.id,
        analysisType: 'video_deepfake',
        status: 'completed',
        results: JSON.stringify(finalResult),
        trustScore: finalResult.trustScore,
        riskLevel: finalResult.riskLevel,
        aiModel: aiModelLabel,
        processingTime,
        explanation: finalResult.explanation,
        confidence: finalResult.confidence,
        flags: JSON.stringify(finalResult.flags),
        recommendations: JSON.stringify(finalResult.recommendations),
      },
    });

    return NextResponse.json({
      success: true,
      reportId: report.id,
      mediaUploadId: mediaUpload.id,
      evidence,
      analysis: finalResult,
      engine,
      framesAnalyzed,
      processingTime,
    });
  } catch (error) {
    console.error('Video analysis error:', error);
    const processingTime = Date.now() - startTime;

    return NextResponse.json(
      {
        error: 'Failed to analyze video',
        details: error instanceof Error ? error.message : 'Unknown error',
        processingTime,
      },
      { status: 500 }
    );
  }
}
