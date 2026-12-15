const crypto = require('crypto');

// =============================================================================
// Backend Vertex AI (facturation Google Cloud pay-as-you-go) avec fallback AI
// Studio (`GEMINI_API_KEY`) si `GOOGLE_SERVICE_ACCOUNT_JSON` est absent.
// =============================================================================

// --- Config Vertex AI ---
const VERTEX_LOCATION = process.env.VERTEX_LOCATION || 'us-central1';

// Modèles Vertex AI par préférence. Les noms diffèrent parfois d'AI Studio.
const VERTEX_IMAGE_MODELS = [
  'gemini-2.5-flash-image',
  'gemini-3-pro-image-preview',
  'gemini-2.0-flash-preview-image-generation',
];
// Noms Vertex AI pour la région us-central1. Les modèles texte "pure"
// (gemini-X-flash) ne sont pas tous publiés sur l'Agent Platform selon la
// configuration du projet. En dernier recours on retombe sur le modèle image
// qui accepte aussi un prompt texte en sortie.
const VERTEX_TEXT_MODELS = [
  'gemini-2.5-flash',
  'gemini-2.5-flash-002',
  'gemini-2.5-flash-001',
  'gemini-2.5-pro',
  'gemini-2.0-flash-001',
  'gemini-1.5-flash-002',
  'gemini-2.5-flash-image', // fallback : image model accepte prompts texte
];

// --- Config AI Studio (fallback) ---
const AI_STUDIO_ROOT = 'https://generativelanguage.googleapis.com/v1beta';
const AI_STUDIO_IMAGE_MODELS = [
  'gemini-3-pro-image-preview',
  'gemini-2.5-flash-image',
  'gemini-2.0-flash-preview-image-generation',
];
const AI_STUDIO_TEXT_MODELS = [
  'gemini-flash-latest',
  'gemini-3-flash-preview',
  'gemini-2.5-flash',
  'gemini-2.0-flash',
];

// =============================================================================
// Auth Vertex AI : signe un JWT avec la clé privée du service account, l'échange
// contre un access_token OAuth, le cache en mémoire le temps du warm start.
// =============================================================================
let cachedToken = null; // { token, exp, email }

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function getAccessToken(credentials) {
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && cachedToken.email === credentials.client_email && cachedToken.exp - now > 60) {
    return cachedToken.token;
  }
  const header = { alg: 'RS256', typ: 'JWT' };
  const claims = {
    iss: credentials.client_email,
    scope: 'https://www.googleapis.com/auth/cloud-platform',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  };
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  const signature = signer.sign(credentials.private_key);
  const jwt = `${signingInput}.${b64url(signature)}`;

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    }),
  });
  const data = await res.json();
  if (!res.ok || !data.access_token) {
    throw new Error(`OAuth token echange : ${data.error_description || data.error || 'inconnu'}`);
  }
  cachedToken = {
    token: data.access_token,
    exp: now + (data.expires_in || 3600),
    email: credentials.client_email,
  };
  return cachedToken.token;
}

function parseServiceAccount(json) {
  try {
    const creds = typeof json === 'string' ? JSON.parse(json) : json;
    if (!creds.client_email || !creds.private_key || !creds.project_id) {
      throw new Error('JSON service account incomplet (champs manquants)');
    }
    return creds;
  } catch (err) {
    throw new Error(`JSON service account invalide : ${err.message}`);
  }
}

// =============================================================================
// Appel Vertex AI : essaie chaque modèle jusqu'à succès ; 404/"not found" -> suivant.
// =============================================================================
// Attend un délai exponentiel (ms). Variation ±20% pour éviter thundering herd.
function sleep(ms) {
  const jitter = ms * (0.8 + Math.random() * 0.4);
  return new Promise(r => setTimeout(r, jitter));
}

async function vertexGenerate(credentials, wantImage, payload) {
  const token = await getAccessToken(credentials);
  const models = wantImage ? VERTEX_IMAGE_MODELS : VERTEX_TEXT_MODELS;
  let lastError = 'Aucun modèle Vertex AI disponible.';
  let lastStatus = 502;

  for (const model of models) {
    const url = `https://${VERTEX_LOCATION}-aiplatform.googleapis.com/v1/projects/${credentials.project_id}/locations/${VERTEX_LOCATION}/publishers/google/models/${model}:generateContent`;

    // Retry sur 429 (rate limit) et 503 (saturé) — Vertex AI en us-central1 a
    // souvent 2 req/s sur Nano Banana Pro. 4 variantes parallèles saturent.
    const maxAttempts = 4;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      let res, data;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        data = await res.json();
      } catch (err) {
        lastError = err.message; lastStatus = 502;
        break; // erreur réseau → on passe au modèle suivant
      }

      if (res.ok) return { ok: true, data, model };

      lastError = data?.error?.message || `HTTP ${res.status}`;
      lastStatus = res.status;

      // Rate limit ou indisponible temporaire : backoff 1s, 2s, 4s, puis fin.
      if ((res.status === 429 || res.status === 503) && attempt < maxAttempts - 1) {
        await sleep(1000 * Math.pow(2, attempt));
        continue;
      }
      break;
    }

    // Erreur persistante : si c'est "modèle introuvable" on tente le suivant,
    // sinon on arrête (quota définitif, contenu refusé, clé invalide…).
    const retryable = lastStatus === 404 || /not found|not supported|does not exist|is not supported/i.test(lastError);
    if (!retryable) return { ok: false, status: lastStatus, error: lastError };
  }
  return { ok: false, status: lastStatus, error: lastError };
}

// =============================================================================
// Fallback AI Studio : logique inchangée (ListModels + cascade).
// =============================================================================
const modelCache = new Map();

async function listAiStudioModels(apiKey) {
  if (modelCache.has(apiKey)) return modelCache.get(apiKey);
  const res = await fetch(`${AI_STUDIO_ROOT}/models?pageSize=200&key=${apiKey}`);
  if (!res.ok) { modelCache.set(apiKey, []); return []; }
  const data = await res.json();
  const names = (data.models || [])
    .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map(m => String(m.name || '').replace(/^models\//, ''));
  modelCache.set(apiKey, names);
  return names;
}

async function aiStudioCandidates(apiKey, wantImage) {
  const available = await listAiStudioModels(apiKey);
  const prefs = wantImage ? AI_STUDIO_IMAGE_MODELS : AI_STUDIO_TEXT_MODELS;
  const ordered = prefs.filter(p => available.includes(p));
  const discovered = available.filter(n => {
    const isImage = /image/i.test(n);
    if (wantImage !== isImage) return false;
    if (/embedding|aqa|tts|native-audio|live/i.test(n)) return false;
    return !ordered.includes(n);
  });
  const fallback = ordered.concat(discovered);
  return fallback.length ? fallback : prefs;
}

async function aiStudioGenerate(apiKey, wantImage, payload) {
  const models = await aiStudioCandidates(apiKey, wantImage);
  let lastError = 'Aucun modèle Gemini disponible pour cette clé.';
  for (const model of models) {
    let res, data;
    try {
      res = await fetch(`${AI_STUDIO_ROOT}/models/${model}:generateContent?key=${apiKey}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      data = await res.json();
    } catch (err) { lastError = err.message; continue; }
    if (res.ok) return { ok: true, data, model };
    lastError = data?.error?.message || `HTTP ${res.status}`;
    const retryable = res.status === 404 || /no longer available|not found|not supported|does not exist/i.test(lastError);
    if (!retryable) return { ok: false, status: res.status, error: lastError };
  }
  return { ok: false, status: 502, error: lastError };
}

// =============================================================================
// Garde-fous (inchangés)
// =============================================================================
const GUARDRAILS_PHOTO = [
  'You are a professional real-estate home-staging image editor.',
  'ABSOLUTE RULES — follow them strictly and never break them:',
  '1. Modify ONLY what the instruction explicitly requests. Never invent, add or remove anything that was not asked for (no extra garage, no extra floor/storey, no extension, no pool, no fence, no additional building, room or furniture unless explicitly requested).',
  '2. Faithfully preserve everything else from the source photo (IMAGE 1): the exact same camera framing, angle, zoom level, proportions and aspect ratio, and the whole surrounding scene (background, neighbouring houses, vegetation, roads, sky and terrain).',
  '3. Never crop, never zoom in, never re-frame or change the composition of IMAGE 1. The output must show the FULL original scene at the same dimensions — the terrain and its surroundings must remain fully visible.',
  '4. Keep every change realistic and physically plausible (correct perspective, scale, lighting and shadows).',
  '5. Output ONLY the edited image — no added text, watermark or border.'
].join('\n');

const GUARDRAILS_PLAN3D = [
  'You are a professional architectural visualisation artist.',
  'IMAGE 1 is a 2D architectural floor plan (a technical drawing seen from above), NOT a photograph.',
  'Your task is to rebuild that plan in 3D. Changing the viewpoint is REQUIRED and expected.',
  'ABSOLUTE RULES — follow them strictly and never break them:',
  '1. The floor plan geometry is the ground truth. Reproduce the SAME layout: same outer shape and proportions, same wall positions, same room count, same room sizes relative to each other, same adjacency between rooms, same door and window openings.',
  '2. Never invent, add, remove, split or merge rooms, walls or levels. Never add a storey, a garage or an extension that is not on the plan. Build exactly what the plan shows and nothing more.',
  '3. Each room must keep the function printed on the plan: a bedroom stays a bedroom, the living/kitchen area stays the living/kitchen area.',
  '4. Keep everything realistic and physically plausible (correct perspective, scale, lighting and shadows).',
  '5. Output ONLY the rendered image — no added text, label, watermark or border.'
].join('\n');

// =============================================================================
// Handler principal
// =============================================================================
exports.handler = async (event) => {
  const headers = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Type': 'application/json'
  };

  if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers, body: '' };
  if (event.httpMethod !== 'POST')     return { statusCode: 405, headers, body: JSON.stringify({ error: 'Method not allowed' }) };

  let body;
  try { body = JSON.parse(event.body || '{}'); }
  catch { return { statusCode: 400, headers, body: JSON.stringify({ error: 'Corps de requête invalide.' }) }; }

  const {
    prompt, mimeType, imageData, referenceImages, zoneImage, userApiKey, analyze,
    guardrails,
    referenceImageData, referenceMimeType
  } = body;

  if (!imageData) {
    return { statusCode: 400, headers, body: JSON.stringify({ error: 'Image manquante.' }) };
  }

  // Choix du backend, dans l'ordre :
  // 1. Vertex AI (GOOGLE_SERVICE_ACCOUNT_JSON) : facturation Cloud, modèle choisi.
  //    Prioritaire même quand une clé utilisateur est envoyée, pour qu'un ancien
  //    localStorage de clé AI Studio ne ramène pas l'erreur "prepayment depleted".
  // 2. Clé utilisateur modal 🔑 (userApiKey) : AI Studio avec cette clé.
  // 3. GEMINI_API_KEY du site (fallback transition) : AI Studio.
  const vertexJson = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  const studioKey = process.env.GEMINI_API_KEY;

  let backend; // 'vertex' | 'ai_studio'
  let credentials; let apiKey;
  try {
    if (vertexJson) {
      backend = 'vertex';
      credentials = parseServiceAccount(vertexJson);
    } else if (userApiKey) {
      backend = 'ai_studio';
      apiKey = userApiKey;
    } else if (studioKey) {
      backend = 'ai_studio';
      apiKey = studioKey;
    } else {
      return { statusCode: 400, headers, body: JSON.stringify({ error: 'Aucune configuration IA disponible (ni GOOGLE_SERVICE_ACCOUNT_JSON ni GEMINI_API_KEY).' }) };
    }
  } catch (err) {
    return { statusCode: 500, headers, body: JSON.stringify({ error: `Configuration IA invalide : ${err.message}` }) };
  }

  const callGenerate = (wantImage, payload) =>
    backend === 'vertex'
      ? vertexGenerate(credentials, wantImage, payload)
      : aiStudioGenerate(apiKey, wantImage, payload);

  // === PASSE 1 (analyse) : texte uniquement ===
  if (analyze) {
    const payload = {
      contents: [{
        role: 'user',
        parts: [
          { text: prompt },
          { inlineData: { mimeType: mimeType || 'image/jpeg', data: imageData } }
        ]
      }],
      generationConfig: { temperature: 0.2 }
    };
    try {
      const r = await callGenerate(false, payload);
      if (!r.ok) {
        return { statusCode: r.status, headers, body: JSON.stringify({ error: `Erreur analyse Gemini : ${r.error}` }) };
      }
      const text = r.data.candidates?.[0]?.content?.parts?.map(p => p.text).filter(Boolean).join('\n') || '';
      return { statusCode: 200, headers, body: JSON.stringify({ text, model: r.model, backend }) };
    } catch (err) {
      return { statusCode: 500, headers, body: JSON.stringify({ error: `Erreur serveur analyse : ${err.message}` }) };
    }
  }

  // === PASSE 2 (génération image) ===
  const isPlan3d = guardrails === 'plan3d';
  const parts = [
    { text: isPlan3d ? GUARDRAILS_PLAN3D : GUARDRAILS_PHOTO },
    { text: prompt },
    { text: isPlan3d ? 'IMAGE 1 (plan source) — le plan 2D à reconstruire en volume :' : 'IMAGE 1 (à transformer) — voici la photo source à modifier :' },
    { inlineData: { mimeType: mimeType || 'image/jpeg', data: imageData } },
  ];

  let nextImageIndex = 2;

  if (zoneImage?.data) {
    parts.push({ text: `IMAGE ${nextImageIndex} (target zone) — same photo as IMAGE 1 with the ZONE TO MODIFY hand-drawn in red. Apply the requested transformation ONLY inside that red zone; everything outside it must remain strictly identical to IMAGE 1. Never reproduce the red strokes or markings in the output:` });
    parts.push({ inlineData: { mimeType: zoneImage.mimeType || 'image/jpeg', data: zoneImage.data } });
    nextImageIndex++;
  }

  const refs = Array.isArray(referenceImages)
    ? referenceImages
    : (referenceImageData ? [{ data: referenceImageData, mimeType: referenceMimeType }] : []);
  refs.forEach((ref) => {
    if (!ref?.data) return;
    parts.push({ text: `IMAGE ${nextImageIndex} (référence) :` });
    parts.push({ inlineData: { mimeType: ref.mimeType || 'image/jpeg', data: ref.data } });
    nextImageIndex++;
  });

  const payload = {
    contents: [{ role: 'user', parts }],
    generationConfig: { responseModalities: ['TEXT', 'IMAGE'] }
  };

  try {
    const r = await callGenerate(true, payload);
    if (!r.ok) {
      return { statusCode: r.status, headers, body: JSON.stringify({ error: `Erreur API Gemini : ${r.error}` }) };
    }
    const imagePart = r.data.candidates?.[0]?.content?.parts?.find(p => p.inlineData);
    if (!imagePart?.inlineData?.data) {
      return { statusCode: 500, headers, body: JSON.stringify({ error: "L'IA n'a pas retourné d'image valide." }) };
    }
    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({
        imageData: imagePart.inlineData.data,
        mimeType: imagePart.inlineData.mimeType || 'image/png',
        model: r.model,
        backend,
      })
    };
  } catch (err) {
    return { statusCode: 500, headers, body: JSON.stringify({ error: `Erreur serveur : ${err.message}` }) };
  }
};
