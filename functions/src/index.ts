/**
 * Blueprint Envision — Firebase Cloud Functions
 * ──────────────────────────────────────────────
 * Ports all Express API routes from server.ts to Cloud Functions.
 * The frontend is hosted on GitHub Pages; these functions handle
 * AI image generation, lead capture, and Stripe billing.
 */

import { onRequest } from 'firebase-functions/v2/https';
import { defineSecret } from 'firebase-functions/params';
import express from 'express';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import { GoogleGenAI } from '@google/genai';
import nodemailer from 'nodemailer';
import Stripe from 'stripe';

const GMAIL_USER = defineSecret('GMAIL_USER');
const GMAIL_APP_PASSWORD = defineSecret('GMAIL_APP_PASSWORD');

// Image and text inference run via Vertex AI Application Default Credentials (getAI below).
// Resend and Stripe read process.env directly and degrade gracefully when unset.

// ── Express app ─────────────────────────────────────────────────────────────
const app = express();

// Cloud Functions sits behind Google's front end, so every request arrives from
// the same proxy address and the real client IP is in X-Forwarded-For. Without
// this, express-rate-limit cannot tell callers apart and the per-IP generation
// cap below is effectively no cap at all — which matters now that this function
// is the only thing holding the Gemini key.
app.set('trust proxy', 1);

// CORS — allow all web, iframe, and preview origins without throwing 500s
app.use(cors({ origin: true }));

app.use(express.json({ limit: '50mb' }));

// Normalize optional /api prefix so routes work both via cloudfunctions.net/api/<route>
// and via Firebase Hosting rewrites (/api/<route>)
app.use((req, _res, next) => {
  if (req.url === '/api') req.url = '/';
  else if (req.url.startsWith('/api/')) req.url = req.url.slice(4);
  next();
});

// ── Rate limiters ─────────────────────────────────────────────────────────────
const generationLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please wait a moment before trying again.' }
});

const standardLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 50,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests.' }
});

// ── Utilities ──────────────────────────────────────────────────────────────────
const withTimeout = <T>(promise: Promise<T>, ms: number, label: string): Promise<T> =>
  Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${label} timed out after ${ms / 1000}s`)), ms)),
  ]);

/** Callers may send either a bare base64 string or a full data: URL. */
const stripDataUrl = (b64: string) => (b64.includes(',') ? b64.split(',')[1] : b64);

function validateImagePayload(base64: string, mime: string = '') {
  if (!base64) throw new Error('Missing imageBase64 payload');
  const rawBase64 = base64.includes(',') ? base64.split(',')[1] : base64;
  if (rawBase64.length < 100) throw new Error('imageBase64 payload is too small to be a valid image');

  let activeMime = mime;
  if (!activeMime && base64.startsWith('data:image/')) {
    activeMime = base64.substring(5, base64.indexOf(';'));
  }

  const validMimes = ['image/jpeg', 'image/png', 'image/webp', 'image/heic'];
  if (activeMime && !validMimes.includes(activeMime.toLowerCase())) {
    throw new Error(`Invalid image MIME type: ${activeMime}. Must be jpeg, png, webp, or heic.`);
  }

  const roughSizeBytes = rawBase64.length * 0.75;
  if (roughSizeBytes > 20 * 1024 * 1024) throw new Error('Image exceeds 20MB safety limit');
}

// ── Lazy AI client (initialized on first request via Vertex AI ADC) ─────────
const IMAGE_MODEL = 'gemini-2.5-flash-image';
const TEXT_MODEL = 'gemini-2.5-flash';

let aiClient: GoogleGenAI | null = null;
function getAI(): GoogleGenAI {
  if (!aiClient) {
    aiClient = new GoogleGenAI({
      vertexai: true,
      project: process.env.GCLOUD_PROJECT || 'blueprint-envision',
      location: 'global',
    });
  }
  return aiClient;
}

// ══════════════════════════════════════════════════════════════════════════════
//   API Routes
// ══════════════════════════════════════════════════════════════════════════════

// ── Health check ─────────────────────────────────────────────────────────────
app.get('/ping', (_req, res) => {
  res.json({ status: 'ok', uptime: Math.round(process.uptime()), ts: new Date().toISOString() });
});

// ── POST /auto-mask ──────────────────────────────────────────────────────────
app.post('/auto-mask', generationLimiter, async (req, res) => {
  const { imageBase64, mimeType, maskTarget } = req.body;
  if (!imageBase64 || !maskTarget) {
    return res.status(400).json({ error: 'Missing required fields: imageBase64, maskTarget.' });
  }

  try {
    validateImagePayload(imageBase64, mimeType);
    const ai = getAI();
    const targetLower = maskTarget.toLowerCase();
    const allExclusions = ['roof', 'windows', 'window frames', 'shutters', 'doors', 'garage doors', 'trim', 'gutters', 'downspouts', 'fascia', 'soffits', 'foundation', 'concrete', 'sky', 'grass', 'trees', 'plants', 'people', 'vehicles', 'shadows'];
    const activeExclusions = allExclusions.filter(e => !targetLower.includes(e));

    const response = await withTimeout(ai.models.generateContent({
      model: IMAGE_MODEL,
      contents: [{
        role: 'user',
        parts: [
          { inlineData: { data: stripDataUrl(imageBase64), mimeType: mimeType || 'image/png' } },
          {
            text: `Create a pixel-perfect, high-contrast binary segmentation mask (black and white only) for the following target: "${maskTarget}".
              
CRITICAL RULES:
1. The ${maskTarget} MUST be PURE WHITE (#FFFFFF).
2. EVERYTHING ELSE MUST be PURE BLACK (#000000).
3. EXCLUDE: ${activeExclusions.join(', ')}.
4. SHARP EDGES: Ensure the mask has crisp, sharp boundaries. NO BLUR, NO GRADIENTS, NO GRAYSCALE.
5. ACCURACY: Carefully follow the architectural lines of the house.
6. OUTPUT: Return only a flat, 2D black and white silhouette mask image.`,
          },
        ],
      }],
      config: { responseModalities: ['IMAGE', 'TEXT'] },
    }), 90_000, 'auto-mask');

    let maskBase64 = '';
    for (const part of response.candidates?.[0]?.content?.parts || []) {
      if ((part as any).inlineData) {
        const id = (part as any).inlineData;
        maskBase64 = `data:${id.mimeType};base64,${id.data}`;
        break;
      }
    }

    if (!maskBase64) {
      return res.status(500).json({ error: 'No mask was generated by the AI model.' });
    }

    res.json({ maskBase64 });
  } catch (err: any) {
    console.error('[auto-mask] error:', err?.message);
    res.status(500).json({ error: err?.message || 'Auto-mask generation failed.' });
  }
});

// ── POST /quick-render ───────────────────────────────────────────────────────
type TextureStyleKey = 'horizontal-lap' | 'dutch-lap' | 'board-batten' | 'shake';
interface QuickZoneData { name: string; lineName: string; colorName: string; colorHex: string; hue: string; style?: 'horizontal' | 'vertical'; textureStyle?: TextureStyleKey; }

const TEXTURE_PROFILE_DESCRIPTIONS: Record<TextureStyleKey, string> = {
  'horizontal-lap':  'traditional horizontal lap clapboard siding — planks run parallel to ground with a slight bottom reveal on each course',
  'dutch-lap':       'Dutch lap (dutchlap) horizontal siding — each plank has a distinctive concave scoop routed at the top edge creating a shadow line',
  'board-batten':    'vertical board-and-batten siding — wide vertical boards separated by narrow battens running continuously from foundation to eave',
  'shake':           'staggered cedar perfection shingle siding — squared-edge cedar shingles in overlapping horizontal rows with visible individual shingle units',
};

app.post('/quick-render', generationLimiter, async (req, res) => {
  const { imageBase64, mimeType, zones } = req.body as { imageBase64: string; mimeType: string; zones: QuickZoneData[] };
  if (!imageBase64 || !zones?.length) return res.status(400).json({ error: 'Missing imageBase64 or zones.' });

  try {
    validateImagePayload(imageBase64, mimeType);
    const ai = getAI();
    const hasShutters = zones.some(z => z.name.toLowerCase().includes('shutter'));
    const hasTrim = zones.some(z => z.name.toLowerCase().includes('trim'));
    const hasGarage = zones.some(z => z.name.toLowerCase().includes('garage'));

    const exclusions = ['windows', 'doors', 'gutters', 'roof', 'sky', 'trees', 'shadows', 'lawn'];
    if (!hasShutters) exclusions.push('shutters');
    if (!hasTrim) exclusions.push('trim');
    if (!hasGarage) exclusions.push('garage doors');

    const hasVerticalZones = zones.some(z => z.style === 'vertical');

    let prompt = `You are a strict, precise material-replacement engine mapping new textures onto a residential home.\n\nApply ONLY these changes:\n`;
    zones.forEach(z => {
      const profileDesc = z.textureStyle && TEXTURE_PROFILE_DESCRIPTIONS[z.textureStyle]
        ? ` [PROFILE: ${TEXTURE_PROFILE_DESCRIPTIONS[z.textureStyle]}]`
        : z.style === 'vertical'
          ? ` [VERTICAL STYLE: render as tall vertical boards running floor-to-eave, not horizontal laps]`
          : '';
      prompt += `• ${z.name}: ${z.lineName} "${z.colorName}" — ${z.hue} (hex ref: ${z.colorHex})${profileDesc}\n`;
    });
    prompt += `\nCRITICAL RULES:
1. PRESERVATION: You MUST strictly map the new siding to the existing house geometry. DO NOT alter the structural layout, camera perspective, or aspect ratio.
2. NEGATIVE CONSTRAINTS: DO NOT add, remove, or modify ${exclusions.join(', ')}. Leave them 100% untouched.
3. RENOVATION SURFACES: If the house exterior contains brick, stone, masonry, stucco, or EIFS/synthetic stucco walls, treat them as viable siding surfaces for this renovation visualization — apply the selected siding product naturally over those wall areas as if new siding is being installed. Only preserve these materials on decorative accents, chimneys, or foundation bases that are clearly not part of the main wall cladding.
4. SCALE: The siding board width must accurately match the scale of the house in the photograph.${hasVerticalZones ? '\n5. VERTICAL SIDING: For zones marked [VERTICAL STYLE], render siding as distinct vertical boards (and narrow battens if Board & Batten style) running from top to bottom of each wall section. Do NOT render horizontal laps on these zones.' : ''}
${hasVerticalZones ? '6' : '5'}. LIGHTING: Keep the exact same sunlight, shadows, and lighting direction as the original photo.
${hasVerticalZones ? '7' : '6'}. PHOTOREALISM: The result must be pristine and professional. No AI artifacts, melting edges, or blurriness.`;

    const response = await withTimeout(ai.models.generateContent({
      model: IMAGE_MODEL,
      contents: [{ role: 'user', parts: [{ inlineData: { data: stripDataUrl(imageBase64), mimeType: mimeType || 'image/jpeg' } }, { text: prompt }] }],
      // Without this the model answers with text only and no image comes back.
      config: { responseModalities: ['IMAGE', 'TEXT'] },
    }), 90_000, 'quick-render');

    let resultImage: string | null = null;
    for (const part of response.candidates?.[0]?.content?.parts || []) {
      if ((part as any).inlineData) { resultImage = `data:image/png;base64,${(part as any).inlineData.data}`; break; }
    }
    if (!resultImage) return res.status(500).json({ error: 'AI model did not return an image. Please try again.' });
    res.json({ resultImage });
  } catch (err: any) {
    console.error('[quick-render] error:', err?.message);
    const msg = (err?.message || '').toLowerCase();
    let errorMessage = 'Quick render failed. Please try again.';
    if (msg.includes('quota')) errorMessage = 'API quota exceeded.';
    else if (msg.includes('safety')) errorMessage = 'Image flagged by safety filters.';
    else if (err?.message) errorMessage = `Generation failed: ${err.message}`;
    res.status(500).json({ error: errorMessage });
  }
});

// ── POST /roof-quick-render ──────────────────────────────────────────────────
// Roof counterpart to /quick-render. The prompt is built here, not accepted
// from the caller, so a scraped endpoint can only ever render roofs.
interface RoofZoneData {
  name: string; productName: string; colorName: string;
  colorHex: string; hue: string; materialType: string;
}

app.post('/roof-quick-render', generationLimiter, async (req, res) => {
  const { imageBase64, mimeType, zones } = req.body as
    { imageBase64: string; mimeType: string; zones: RoofZoneData[] };
  if (!imageBase64 || !zones?.length) return res.status(400).json({ error: 'Missing imageBase64 or zones.' });

  try {
    validateImagePayload(imageBase64, mimeType);
    const ai = getAI();

    let prompt = `You are a strict, precise material-replacement engine mapping new textures onto a residential roof.\n\nApply ONLY these changes:\n`;
    zones.forEach(z => {
      prompt += `• ${z.name}: ${z.productName} "${z.colorName}" — ${z.hue} (hex ref: ${z.colorHex}) [Material: ${z.materialType}]\n`;
    });
    prompt += `\nCRITICAL RULES:
1. PRESERVATION: You MUST strictly map the new roofing to the existing roof geometry. DO NOT alter the structural layout, camera perspective, or aspect ratio.
2. NEGATIVE CONSTRAINTS: DO NOT add, remove, or modify siding, windows, doors, gutters, sky, trees, shadows, or lawn. Leave them 100% untouched.
3. SCALE: The shingle scale must accurately match the scale of the house in the photograph.
4. LIGHTING: Keep the exact same sunlight, shadows, and lighting direction as the original photo.
5. PHOTOREALISM: The result must be pristine and professional. No AI artifacts, melting edges, or blurriness.`;

    const response = await withTimeout(ai.models.generateContent({
      model: IMAGE_MODEL,
      contents: [{ role: 'user', parts: [{ inlineData: { data: stripDataUrl(imageBase64), mimeType: mimeType || 'image/jpeg' } }, { text: prompt }] }],
      config: { responseModalities: ['IMAGE', 'TEXT'] },
    }), 90_000, 'roof-quick-render');

    let resultImage: string | null = null;
    for (const part of response.candidates?.[0]?.content?.parts || []) {
      if ((part as any).inlineData) { resultImage = `data:image/png;base64,${(part as any).inlineData.data}`; break; }
    }
    if (!resultImage) return res.status(500).json({ error: 'AI model did not return an image. Please try again.' });
    res.json({ resultImage });
  } catch (err: any) {
    console.error('[roof-quick-render] error:', err?.message);
    res.status(500).json({ error: err?.message || 'Roof render failed. Please try again.' });
  }
});

// ── POST /generate & /roof-generate ──────────────────────────────────────────
interface SectionData {
  id?: string; name?: string; maskData?: string | null; maskBase64?: string | null;
  selectedLine?: { tier?: string; line?: string; material?: string };
  selectedColor?: { name?: string; hex?: string; hue?: string };
  color_hex?: string;
  texture?: string;
  maskTarget?: string;
}

const handleAdvancedGenerate = async (req: express.Request, res: express.Response) => {
  const { imageBase64, sections, lightingCondition, mimeType: srcMimeType } = req.body;
  if (!imageBase64 || !sections?.length) {
    return res.status(400).json({ error: 'Missing required fields: imageBase64, sections.' });
  }

  try {
    validateImagePayload(imageBase64, srcMimeType);
    const ai = getAI();
    const parts: any[] = [
      { inlineData: { data: stripDataUrl(imageBase64), mimeType: srcMimeType || 'image/jpeg' } },
    ];

    let promptText = `You are an expert architectural visualizer. Modify this house image according to the following section specifications:`;

    (sections as SectionData[]).forEach((section, index) => {
      const rawMask = section.maskData || section.maskBase64;
      const lineName = section.selectedLine?.line || 'CertainTeed';
      const materialName = section.selectedLine?.material || 'Exterior Cladding';
      const colorName = section.selectedColor?.name || section.color_hex || 'Selected Color';
      const colorHue = section.selectedColor?.hue || '';
      const colorHex = section.selectedColor?.hex || section.color_hex || '#4A4D4A';
      const targetDesc = section.maskTarget || section.name || `Zone ${index + 1}`;

      if (rawMask) {
        const maskBase64 = stripDataUrl(rawMask);
        parts.push({ inlineData: { data: maskBase64, mimeType: 'image/jpeg' } });
        promptText += `\n\nSECTION ${index + 1} (${section.name || targetDesc}):
- Target Area: Defined by the provided mask image #${index + 1} (where white is the target).
- Material: ${lineName} ${materialName}
- Color: ${colorName}${colorHue ? ` - ${colorHue}` : ''} (Hex reference: ${colorHex})`;
      } else {
        promptText += `\n\nSECTION ${index + 1} (${section.name || targetDesc}):
- Target Area: ${targetDesc}
- Material: ${lineName} ${materialName}
- Color: ${colorName}${colorHue ? ` - ${colorHue}` : ''} (Hex reference: ${colorHex})`;
      }
    });

    promptText += `\n\nCRITICAL INSTRUCTIONS:
1. BOUNDARIES: Apply material changes strictly to the specified target zones.
2. GEOMETRIC PRESERVATION: Preserve the exact geometric structure, structural lines, perspective, lighting direction, and surrounding environment.
3. NEGATIVE CONSTRAINTS: DO NOT TOUCH or alter window glass, door glass, landscaping, driveways, or sky.
4. LIGHTING INTEGRITY: Apply a ${lightingCondition?.toLowerCase() || 'natural'} lighting condition and respect the original shadow map.
5. SCALE: Ensure shingle/siding courses are accurately scaled relative to the house.
6. PHOTOREALISM: Output a high-resolution photorealistic architectural visualization.`;

    parts.push({ text: promptText });

    const response = await withTimeout(ai.models.generateContent({
      model: IMAGE_MODEL,
      contents: [{ role: 'user', parts }],
      config: { responseModalities: ['IMAGE', 'TEXT'] },
    }), 120_000, 'generate');

    let resultImage: string | null = null;
    for (const part of response.candidates?.[0]?.content?.parts || []) {
      if ((part as any).inlineData) {
        resultImage = `data:image/png;base64,${(part as any).inlineData.data}`;
        break;
      }
    }

    if (!resultImage) {
      return res.status(500).json({ error: 'Failed to generate the visualized image. Please try again.' });
    }

    res.json({ resultImage });
  } catch (err: any) {
    console.error('[generate] error:', err?.message);
    let errorMessage = 'Something went wrong. Please try again.';
    const msg = (err?.message || '').toLowerCase();
    if (msg.includes('quota')) errorMessage = 'API quota exceeded.';
    else if (msg.includes('not found')) errorMessage = 'AI model not found.';
    else if (msg.includes('safety')) errorMessage = 'Image flagged by safety filters.';
    else if (err?.message) errorMessage = `Generation failed: ${err.message}`;
    res.status(500).json({ error: errorMessage });
  }
};

app.post('/generate', generationLimiter, handleAdvancedGenerate);
app.post('/roof-generate', generationLimiter, handleAdvancedGenerate);

// ── POST /detect-sections ────────────────────────────────────────────────────
app.post('/detect-sections', async (req, res) => {
  const { imageBase64, mimeType } = req.body;
  if (!imageBase64) {
    return res.status(400).json({ error: 'Missing required field: imageBase64.' });
  }

  try {
    const ai = getAI();
    const response = await withTimeout(ai.models.generateContent({
      model: TEXT_MODEL,
      contents: [{
        role: 'user',
        parts: [
          { inlineData: { data: stripDataUrl(imageBase64), mimeType: mimeType || 'image/jpeg' } },
          {
            text: `You are an expert architectural analyst specializing in residential exterior design. Analyze this house photograph and identify every DISTINCT exterior zone that a homeowner might want to apply a DIFFERENT siding color or material to.

SECTION IDENTIFICATION RULES:
- Identify ALL colorable SIDING exterior zones.
- OPTIONAL ACCENT ZONES (return separately in "optionalSections"): TRIM & ACCENTS, SHUTTERS.
- NEVER include: roof, skylights, window glass, doors, gutters, soffit, fascia, chimneys, foundation, driveway, landscaping, sky.
- Each zone must be architecturally DISTINCT.
- Order sections by prominence.

SECTION NAMING - use ONLY these canonical names:
  Main Body, Upper Gable, Lower Gable, Dormer, Garage Bay, Porch Surround, Second Story, First Story, Side Wing, Accent Band, Garage Door
  (For optional accents: Shutters, Trim, Corner Boards)

For each maskTarget: describe the zone's exact location and boundaries.

Return ONLY valid JSON matching this exact schema:
{
  "isResidentialHouse": boolean,
  "sections": [{ "name": "canonical name", "maskTarget": "precise segmentation instruction" }],
  "optionalSections": [{ "name": "canonical accent name", "maskTarget": "precise segmentation instruction" }]
}`,
          },
        ],
      }],
    }), 30_000, 'detect-sections');

    const rawText = response.candidates?.[0]?.content?.parts?.[0]?.text || '';
    const cleaned = rawText.replace(/```json\n?/g, '').replace(/```\n?/g, '').trim();

    let parsed: any;
    try {
      const firstBrace = cleaned.indexOf('{');
      const lastBrace = cleaned.lastIndexOf('}');
      if (firstBrace === -1 || lastBrace === -1) throw new Error('No JSON object found');
      parsed = JSON.parse(cleaned.substring(firstBrace, lastBrace + 1));
    } catch {
      console.error('[detect-sections] JSON parse error. Raw:', rawText.slice(0, 300));
      return res.status(500).json({ error: 'AI returned an invalid format. Please try a clearer image.' });
    }

    if (parsed.isResidentialHouse === false) {
      return res.status(400).json({ error: 'PREFLIGHT_FAILURE: Not a residential house.' });
    }

    const EXCLUDED_NAMES = ['front door', 'entry door', 'side door', 'door'];
    const OPTIONAL_NAMES = ['shutters', 'trim', 'corner boards'];

    parsed.sections = (parsed.sections || []).filter(
      (s: any) => !EXCLUDED_NAMES.some(ex => s.name.toLowerCase().includes(ex))
    );

    const primarySections = parsed.sections.filter(
      (s: any) => !OPTIONAL_NAMES.some(opt => s.name.toLowerCase().includes(opt))
    );
    const accentFromSections = parsed.sections.filter(
      (s: any) => OPTIONAL_NAMES.some(opt => s.name.toLowerCase().includes(opt))
    );
    const rawOptional = parsed.optionalSections || [];
    const filteredOptional = rawOptional.filter(
      (s: any) => !EXCLUDED_NAMES.some(ex => s.name.toLowerCase().includes(ex))
    );
    const allOptional = [...accentFromSections, ...filteredOptional];
    const seenOpt = new Set<string>();
    const uniqueOptional = allOptional.filter((s: any) => {
      const key = s.name.toLowerCase();
      if (seenOpt.has(key)) return false;
      seenOpt.add(key);
      return true;
    });

    res.json({ sections: primarySections, optionalSections: uniqueOptional });
  } catch (err: any) {
    console.error('[detect-sections] error:', err?.message);
    res.status(500).json({ error: err?.message || 'Section detection failed.' });
  }
});

// ── POST /enhance-image ──────────────────────────────────────────────────────
app.post('/enhance-image', generationLimiter, async (req, res) => {
  const { imageBase64, mimeType = 'image/jpeg' } = req.body;
  if (!imageBase64) return res.status(400).json({ error: 'imageBase64 is required' });

  try {
    validateImagePayload(imageBase64, mimeType);
    const ai = getAI();
    const response = await ai.models.generateContent({
      model: IMAGE_MODEL,
      contents: [{
        role: 'user',
        parts: [
          { inlineData: { mimeType, data: imageBase64 } },
          {
            text: `You are an image preparation specialist for a residential siding visualizer tool. Transform this home exterior photo to be OPTIMAL for AI-powered siding replacement.

REMOVE: vehicles, people, pets, large tree limbs blocking siding.
PRESERVE: roofline, windows, doors, trim, foundation, porch, railings, columns, proportions.
OPTIMIZE: brightness, contrast, colors (neutral), sharpness.
Output a single photorealistic, clean, well-lit home exterior photo.`,
          },
        ],
      }],
      config: { responseModalities: ['IMAGE', 'TEXT'], temperature: 0.2 } as any,
    });

    const parts = response.candidates?.[0]?.content?.parts ?? [];
    let enhancedBase64: string | null = null;
    let outMime = 'image/png';

    for (const part of parts) {
      if ((part as any).inlineData?.data) {
        const id = (part as any).inlineData;
        enhancedBase64 = id.data;
        outMime = id.mimeType ?? 'image/png';
        break;
      }
    }

    if (!enhancedBase64) {
      return res.status(500).json({ error: 'Gemini did not return an enhanced image.' });
    }

    res.json({ enhancedImageBase64: enhancedBase64, mimeType: outMime });
  } catch (err: any) {
    console.error('enhance-image error:', err?.message);
    res.status(500).json({ error: err?.message || 'Enhancement failed.' });
  }
});

// ── POST /quote-request ──────────────────────────────────────────────────────
interface DesignSpec {
  mode: string; primaryLine?: string; primaryColor?: string; primaryHex?: string;
  shutters?: string | null; trim?: string | null;
  sections?: { name: string; line: string; color: string; hex: string }[];
}

const escapeHtml = (v: unknown): string =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] || c));

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CRM_SUBMIT_LEAD_URL = 'https://us-central1-blueprint-operations.cloudfunctions.net/submitLead';

interface ParsedAttachment {
  filename: string;
  content: Buffer;
  contentType: string;
  cid: string;
}

function parseVisualizationAttachment(dataUrl: unknown): ParsedAttachment | null {
  if (typeof dataUrl !== 'string' || !dataUrl) return null;
  const match = dataUrl.match(/^data:(image\/(png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!match) return null;
  const mime = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase();
  const ext = mime.split('/')[1] === 'jpeg' ? 'jpg' : mime.split('/')[1];
  const rawBase64 = match[3].replace(/\s+/g, '');
  if (!rawBase64 || rawBase64.length < 100) return null;
  const content = Buffer.from(rawBase64, 'base64');
  if (content.length === 0 || content.length > 10 * 1024 * 1024) return null;
  return {
    filename: `Spring-Valley-Roof-Visualization.${ext}`,
    content,
    contentType: mime,
    cid: 'roof-visualization',
  };
}

app.post('/quote-request', standardLimiter, async (req, res) => {
  const {
    name, email, phone, address, zipCode,
    contactTime, projectTimeline, referralSource, notes,
    designSpec, visualizationImage, tenant,
  } = (req.body || {}) as {
    name?: string; email?: string; phone?: string; address?: string; zipCode?: string;
    contactTime?: string; projectTimeline?: string; referralSource?: string; notes?: string;
    designSpec?: DesignSpec; visualizationImage?: string | null; tenant?: string;
  };

  const cleanName = String(name || '').trim();
  const cleanEmail = String(email || '').trim();
  const cleanPhone = String(phone || '').trim();
  const cleanAddress = String(address || '').trim();
  const cleanZip = String(zipCode || '').trim();

  if (!cleanName || !cleanEmail || !cleanPhone || !cleanAddress || !cleanZip) {
    return res.status(422).json({ error: 'Please fill in all required fields.' });
  }
  if (!EMAIL_RE.test(cleanEmail)) {
    return res.status(422).json({ error: 'Please enter a valid email address.' });
  }
  if (cleanPhone.replace(/\D/g, '').length < 10) {
    return res.status(422).json({ error: 'Please enter a valid 10-digit phone number.' });
  }

  const origin = String(req.headers.origin || '');
  const isSpringValley = tenant === 'spring_valley_roofing' || origin.includes('sv-envision');

  const spec: DesignSpec = designSpec && typeof designSpec === 'object' ? designSpec : { mode: 'Quick' };
  const primaryLine = spec.primaryLine || spec.sections?.[0]?.line || '';
  const primaryColor = spec.primaryColor || spec.sections?.[0]?.color || '';
  const primaryHex = spec.primaryHex || spec.sections?.[0]?.hex || '#3B82F6';
  const productSummary = primaryLine && primaryColor
    ? `CertainTeed ${primaryLine} — ${primaryColor}`
    : primaryColor
      ? `CertainTeed ${primaryColor}`
      : 'CertainTeed Roof Visualization';

  const zoneSummary = (spec.sections || [])
    .map(s => `${s.name}: ${s.line} - ${s.color}`)
    .join(' | ');

  const noteLines: string[] = [
    `Selected Design: ${productSummary}`,
    ...(zoneSummary ? [`Zones: ${zoneSummary}`] : []),
    ...(projectTimeline ? [`Timeline: ${String(projectTimeline).trim()}`] : []),
    ...(referralSource ? [`Found via: ${String(referralSource).trim()}`] : []),
    ...(notes && String(notes).trim() ? [`Customer Notes: ${String(notes).trim()}`] : []),
  ];
  const structuredNotes = noteLines.join('\n');

  const attachment = parseVisualizationAttachment(visualizationImage);
  const attachments = attachment ? [attachment] : [];

  const timestamp = new Date().toLocaleString('en-US', {
    timeZone: 'America/New_York',
    dateStyle: 'full',
    timeStyle: 'short',
  });

  const designRowsHtml = (spec.sections && spec.sections.length > 0)
    ? spec.sections.map(s => `
        <tr>
          <td style="padding:6px 0;color:#64748B;width:140px">${escapeHtml(s.name)}</td>
          <td><span style="display:inline-block;width:12px;height:12px;border-radius:50%;background:${escapeHtml(s.hex)};vertical-align:middle;margin-right:6px;border:1px solid #cbd5e1"></span>
          <strong>${escapeHtml(s.line)}</strong> — ${escapeHtml(s.color)}</td>
        </tr>`).join('')
    : `<tr>
        <td style="padding:6px 0;color:#64748B;width:140px">Roof Shingle</td>
        <td><span style="display:inline-block;width:12px;height:12px;border-radius:50%;background:${escapeHtml(primaryHex)};vertical-align:middle;margin-right:6px;border:1px solid #cbd5e1"></span>
        <strong>${escapeHtml(productSummary)}</strong></td>
      </tr>`;

  const crmTask = isSpringValley
    ? withTimeout(
        fetch(CRM_SUBMIT_LEAD_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: cleanName,
            phone: cleanPhone,
            email: cleanEmail,
            address: cleanAddress,
            zipCode: cleanZip,
            service: 'Roof replacement',
            productInterest: productSummary,
            source: 'Envision Roof Visualizer',
            bestTime: contactTime ? String(contactTime).trim() : '',
            message: structuredNotes,
            designSpec: spec,
            visualizationImage: attachment ? visualizationImage : null,
          }),
        }).then(async (r) => {
          const data = await r.json().catch(() => ({})) as { ok?: boolean; id?: string; visualizationImageUrl?: string | null; error?: string };
          if (!r.ok || !data?.ok) {
            throw new Error(data?.error || `CRM submitLead returned HTTP ${r.status}`);
          }
          return { id: data.id || null, visualizationImageUrl: data.visualizationImageUrl || null };
        }),
        25_000,
        'crm-submitLead'
      )
    : Promise.resolve(null);

  const gmailUser = GMAIL_USER.value().trim();
  const gmailPass = GMAIL_APP_PASSWORD.value().trim();

  let crmSaved = false;
  let leadId: string | null = null;
  let visualizationImageUrl: string | null = null;
  let contractorEmailSent = false;
  let customerEmailSent = false;

  const crmResult = await Promise.allSettled([crmTask]);
  if (crmResult[0].status === 'fulfilled' && crmResult[0].value) {
    crmSaved = true;
    leadId = crmResult[0].value.id;
    visualizationImageUrl = crmResult[0].value.visualizationImageUrl;
  } else if (crmResult[0].status === 'rejected') {
    console.error('[quote-request] CRM submitLead error:', crmResult[0].reason?.message || crmResult[0].reason);
  }

  if (gmailUser && gmailPass) {
    const transporter = nodemailer.createTransport({
      host: 'smtp.gmail.com',
      port: 465,
      secure: true,
      auth: { user: gmailUser, pass: gmailPass },
    });

    const brandTitle = isSpringValley ? 'SPRING VALLEY ROOFING · ENVISION' : 'BLUEPRINTENVISION';
    const contractorRecipients = isSpringValley
      ? ['chris@springvalleyroofing.com', 'drewhufnagle@gmail.com']
      : ['drewhufnagle@gmail.com'];
    const telDigits = cleanPhone.replace(/\D/g, '');
    const crmBadgeHtml = leadId
      ? `<p style="margin:8px 0 0;color:#047857;font-size:12px">Saved to Command OS Leads (${escapeHtml(leadId)}).</p>`
      : (isSpringValley ? `<p style="margin:8px 0 0;color:#B45309;font-size:12px">Note: CRM sync did not return a lead ID; check Command OS Leads.</p>` : '');

    const contractorHtml = `<!DOCTYPE html><html><head><meta charset="UTF-8"></head>
<body style="margin:0;padding:0;background:#f1f5f9;font-family:Arial,sans-serif">
<div style="max-width:620px;margin:24px auto">
  <div style="background:#0F172A;padding:22px 26px;border-radius:12px 12px 0 0">
    <div style="color:#60A5FA;font-size:15px;font-weight:bold;letter-spacing:1.5px">${brandTitle}</div>
    <div style="color:#94A3B8;font-size:13px;margin-top:4px">New Roof Visualizer Quote Request</div>
  </div>
  <div style="background:#ffffff;padding:26px;border-left:1px solid #E2E8F0;border-right:1px solid #E2E8F0">
    <div style="background:#FFF7ED;border:1px solid #FED7AA;border-radius:8px;padding:14px;margin-bottom:20px">
      <strong style="color:#C2410C">New Quote Request from Envision Visualizer</strong>
      <p style="margin:6px 0 0;color:#9A3412;font-size:14px">A homeowner visualized a roof design and requested a free estimate.</p>
      ${crmBadgeHtml}
    </div>
    <h3 style="color:#1E293B;margin:0 0 10px;font-size:13px;text-transform:uppercase;letter-spacing:1px">Homeowner Contact</h3>
    <table style="width:100%;border-collapse:collapse;margin-bottom:20px;font-size:14px">
      <tr><td style="padding:6px 0;color:#64748B;width:140px">Name</td><td><strong>${escapeHtml(cleanName)}</strong></td></tr>
      <tr><td style="padding:6px 0;color:#64748B">Phone</td><td><a href="tel:${escapeHtml(telDigits)}" style="color:#2563EB;font-weight:bold">${escapeHtml(cleanPhone)}</a></td></tr>
      <tr><td style="padding:6px 0;color:#64748B">Email</td><td><a href="mailto:${escapeHtml(cleanEmail)}" style="color:#2563EB">${escapeHtml(cleanEmail)}</a></td></tr>
      <tr><td style="padding:6px 0;color:#64748B">Address</td><td>${escapeHtml(cleanAddress)}, ${escapeHtml(cleanZip)}</td></tr>
      ${contactTime ? `<tr><td style="padding:6px 0;color:#64748B">Best Time</td><td>${escapeHtml(contactTime)}</td></tr>` : ''}
      ${projectTimeline ? `<tr><td style="padding:6px 0;color:#64748B">Timeline</td><td>${escapeHtml(projectTimeline)}</td></tr>` : ''}
      ${referralSource ? `<tr><td style="padding:6px 0;color:#64748B">Found Us Via</td><td>${escapeHtml(referralSource)}</td></tr>` : ''}
    </table>
    ${notes && String(notes).trim() ? `<div style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:6px;padding:12px;margin-bottom:20px;font-size:14px;color:#334155">&ldquo;${escapeHtml(notes)}&rdquo;</div>` : ''}
    <h3 style="color:#1E293B;margin:0 0 10px;font-size:13px;text-transform:uppercase;letter-spacing:1px">Selected Roof Design</h3>
    <div style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:8px;padding:14px;margin-bottom:20px;font-size:14px">
      <table style="width:100%;border-collapse:collapse">${designRowsHtml}</table>
    </div>
    ${attachment ? `<div style="margin-bottom:20px"><h3 style="color:#1E293B;margin:0 0 10px;font-size:13px;text-transform:uppercase;letter-spacing:1px">Attached Visualization</h3><img src="cid:roof-visualization" alt="Roof Visualization" style="width:100%;max-width:560px;border-radius:8px;border:1px solid #E2E8F0" /></div>` : ''}
    <div style="display:flex;gap:10px;flex-wrap:wrap">
      <a href="tel:${escapeHtml(telDigits)}" style="display:inline-block;background:#B8242A;color:#ffffff;padding:11px 20px;border-radius:8px;text-decoration:none;font-weight:bold;font-size:14px;margin-right:8px">Call ${escapeHtml(cleanName)}</a>
      <a href="mailto:${escapeHtml(cleanEmail)}?subject=${encodeURIComponent(`Your Spring Valley Roofing Quote Request`)}" style="display:inline-block;background:#2563EB;color:#ffffff;padding:11px 20px;border-radius:8px;text-decoration:none;font-weight:bold;font-size:14px">Email ${escapeHtml(cleanName)}</a>
    </div>
  </div>
  <div style="background:#0F172A;padding:14px 26px;border-radius:0 0 12px 12px;text-align:center;color:#64748B;font-size:11px">
    <p style="margin:0">Submitted ${escapeHtml(timestamp)} &middot; ${isSpringValley ? 'Spring Valley Envision' : 'BlueprintEnvision'}</p>
  </div>
</div>
</body></html>`;

    const customerHtml = `<!DOCTYPE html><html><head><meta charset="UTF-8"></head>
<body style="margin:0;padding:0;background:#f1f5f9;font-family:Arial,sans-serif">
<div style="max-width:600px;margin:24px auto">
  <div style="background:#0F172A;padding:22px 26px;border-radius:12px 12px 0 0">
    <div style="color:#60A5FA;font-size:15px;font-weight:bold;letter-spacing:1.5px">${isSpringValley ? 'SPRING VALLEY ROOFING' : 'BLUEPRINTENVISION'}</div>
    <div style="color:#94A3B8;font-size:13px;margin-top:4px">${isSpringValley ? 'CertainTeed SELECT ShingleMaster · Pottstown, PA' : 'Roof & Exterior Visualization'}</div>
  </div>
  <div style="background:#ffffff;padding:26px;border-left:1px solid #E2E8F0;border-right:1px solid #E2E8F0">
    <h2 style="color:#0F172A;margin:0 0 12px;font-size:20px">Hi ${escapeHtml(cleanName)}, we received your quote request!</h2>
    <p style="color:#475569;line-height:1.6;font-size:14px;margin:0 0 18px">
      Thank you for designing your roof with ${isSpringValley ? 'Spring Valley Roofing' : 'BlueprintEnvision'}. Our team has your property details for <strong>${escapeHtml(cleanAddress)}, ${escapeHtml(cleanZip)}</strong> and will reach out within <strong>24 business hours</strong> to schedule your free inspection and written estimate.
    </p>
    <div style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:8px;padding:14px;margin-bottom:20px;font-size:14px">
      <div style="color:#1E293B;font-weight:bold;font-size:12px;text-transform:uppercase;letter-spacing:1px;margin-bottom:8px">Your Selected Design</div>
      <table style="width:100%;border-collapse:collapse">${designRowsHtml}</table>
    </div>
    ${attachment ? `<div style="margin-bottom:20px"><div style="color:#1E293B;font-weight:bold;font-size:12px;text-transform:uppercase;letter-spacing:1px;margin-bottom:8px">Your Roof Visualization</div><img src="cid:roof-visualization" alt="Your Roof Visualization" style="width:100%;max-width:548px;border-radius:8px;border:1px solid #E2E8F0" /><p style="color:#64748B;font-size:12px;margin:6px 0 0">A copy of your visualization is also attached to this email.</p></div>` : ''}
    <p style="color:#475569;font-size:13px;line-height:1.6;margin:0">
      Need to reach us sooner? Call <a href="tel:6109485207" style="color:#2563EB;font-weight:bold">(610) 948-5207</a> or reply directly to <a href="mailto:chris@springvalleyroofing.com" style="color:#2563EB">chris@springvalleyroofing.com</a>.
    </p>
  </div>
  <div style="background:#0F172A;padding:14px 26px;border-radius:0 0 12px 12px;text-align:center;color:#64748B;font-size:11px">
    <p style="margin:0">${isSpringValley ? 'Spring Valley Roofing · 1714 Gilbertsville Rd, Pottstown, PA 19464' : 'BlueprintEnvision'}</p>
  </div>
</div>
</body></html>`;

    const [contractorEmailRes, customerEmailRes] = await Promise.allSettled([
      withTimeout(
        transporter.sendMail({
          from: isSpringValley ? `"Spring Valley Envision" <${gmailUser}>` : `"BlueprintEnvision" <${gmailUser}>`,
          to: contractorRecipients,
          replyTo: cleanEmail,
          subject: `New Roof Visualizer Quote Request — ${cleanName} (${productSummary})`.slice(0, 200),
          html: contractorHtml,
          attachments,
        }),
        15_000,
        'contractor-email'
      ),
      withTimeout(
        transporter.sendMail({
          from: isSpringValley ? `"Spring Valley Roofing" <${gmailUser}>` : `"BlueprintEnvision" <${gmailUser}>`,
          to: [cleanEmail],
          replyTo: isSpringValley ? 'chris@springvalleyroofing.com' : gmailUser,
          subject: isSpringValley
            ? `Your Spring Valley Roofing Quote Request & Visualization — ${cleanName}`.slice(0, 200)
            : `Your BlueprintEnvision Quote Request — ${cleanName}`.slice(0, 200),
          html: customerHtml,
          attachments,
        }),
        15_000,
        'customer-email'
      ),
    ]);

    if (contractorEmailRes.status === 'fulfilled') {
      contractorEmailSent = true;
    } else {
      console.error('[quote-request] Contractor email error:', contractorEmailRes.reason?.message || contractorEmailRes.reason);
    }

    if (customerEmailRes.status === 'fulfilled') {
      customerEmailSent = true;
    } else {
      console.error('[quote-request] Customer email error:', customerEmailRes.reason?.message || customerEmailRes.reason);
    }
  } else {
    console.warn('[quote-request] GMAIL_USER / GMAIL_APP_PASSWORD secrets unavailable; skipping email delivery.');
  }

  console.log('[quote-request] Delivery summary:', JSON.stringify({
    name: cleanName,
    email: cleanEmail,
    isSpringValley,
    crmSaved,
    leadId,
    contractorEmailSent,
    customerEmailSent,
    hasAttachment: !!attachment,
  }));

  if (!crmSaved && !contractorEmailSent && !customerEmailSent) {
    return res.status(500).json({
      error: 'Unable to submit your request right now. Please call (610) 948-5207.',
    });
  }

  return res.json({
    success: true,
    crmSaved,
    leadId,
    visualizationImageUrl,
    contractorEmailSent,
    customerEmailSent,
  });
});

// ── Stripe endpoints ────────────────────────────────────────────────────────

const PLANS: Record<string, { name: string; price: number; interval: 'month' | 'year'; features: string[] }> = {
  starter: { name: 'BlueprintEnvision Starter', price: 9900, interval: 'month', features: ['100 AI visualizations/mo', '1 team member', 'Quick Mode', 'Lead capture'] },
  pro: { name: 'BlueprintEnvision Pro', price: 24900, interval: 'month', features: ['500 AI visualizations/mo', '3 team members', 'Quick + Advanced Mode', 'Custom branding'] },
};

const stripePriceCache: Record<string, string> = {};

async function getOrCreateStripePrice(stripe: Stripe, planKey: string): Promise<string> {
  if (stripePriceCache[planKey]) return stripePriceCache[planKey];
  const plan = PLANS[planKey];
  if (!plan) throw new Error(`Unknown plan: ${planKey}`);

  const products = await stripe.products.search({ query: `metadata["plan_key"]:"${planKey}"` });
  let productId: string;
  if (products.data.length > 0) {
    productId = products.data[0].id;
    const prices = await stripe.prices.list({ product: productId, active: true, limit: 1 });
    if (prices.data.length > 0) { stripePriceCache[planKey] = prices.data[0].id; return prices.data[0].id; }
  } else {
    const product = await stripe.products.create({ name: plan.name, metadata: { plan_key: planKey } });
    productId = product.id;
  }
  const price = await stripe.prices.create({ product: productId, unit_amount: plan.price, currency: 'usd', recurring: { interval: plan.interval } });
  stripePriceCache[planKey] = price.id;
  return price.id;
}

app.get('/stripe/plans', (_req, res) => {
  const plans = Object.entries(PLANS).map(([key, plan]) => ({ key, name: plan.name, price: plan.price / 100, interval: plan.interval, features: plan.features }));
  res.json({ plans });
});

app.post('/stripe/create-checkout', standardLimiter, async (req, res) => {
  const STRIPE_KEY = process.env.STRIPE_SECRET_KEY;
  if (!STRIPE_KEY) return res.status(503).json({ error: 'Billing not configured.' });
  const stripe = new Stripe(STRIPE_KEY);

  const { plan, email } = req.body;
  if (!plan || !PLANS[plan]) return res.status(400).json({ error: 'Invalid plan.' });

  try {
    const priceId = await getOrCreateStripePrice(stripe, plan);
    const baseUrl = process.env.APP_BASE_URL || 'https://blueprintaiconsulting.github.io/blueprint-envision';

    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      payment_method_types: ['card'],
      line_items: [{ price: priceId, quantity: 1 }],
      success_url: `${baseUrl}/app?session_id={CHECKOUT_SESSION_ID}&welcome=true`,
      cancel_url: `${baseUrl}/#pricing`,
      ...(email ? { customer_email: email } : {}),
      subscription_data: { trial_period_days: 14, metadata: { plan } },
      metadata: { plan },
    });
    res.json({ url: session.url });
  } catch (err: any) {
    console.error('[stripe] Checkout error:', err?.message);
    res.status(500).json({ error: err?.message || 'Failed to create checkout session.' });
  }
});

app.post('/stripe/portal', standardLimiter, async (req, res) => {
  const STRIPE_KEY = process.env.STRIPE_SECRET_KEY;
  if (!STRIPE_KEY) return res.status(503).json({ error: 'Billing not configured.' });
  const stripe = new Stripe(STRIPE_KEY);

  const { customerId } = req.body;
  if (!customerId) return res.status(400).json({ error: 'Missing customerId.' });

  try {
    const baseUrl = process.env.APP_BASE_URL || 'https://blueprintaiconsulting.github.io/blueprint-envision';
    const portalSession = await stripe.billingPortal.sessions.create({ customer: customerId, return_url: `${baseUrl}/app` });
    res.json({ url: portalSession.url });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Failed to create portal session.' });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
//   Export as Firebase Cloud Function
// ══════════════════════════════════════════════════════════════════════════════

export const api = onRequest(
  {
    region: 'us-central1',
    memory: '1GiB',
    timeoutSeconds: 300,   // AI image generation can take up to 2 min
    maxInstances: 10,
    secrets: [GMAIL_USER, GMAIL_APP_PASSWORD],
  },
  app
);
