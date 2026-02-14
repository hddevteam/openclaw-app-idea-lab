import { request } from 'undici';

const API_VERSION = process.env.AZURE_OPENAI_API_VERSION || '2025-04-01-preview';

function buildApiVersionCandidates(){
  const candidates = [
    API_VERSION,
    '2024-10-21',
    '2024-08-01-preview',
    '2025-04-01-preview',
  ];
  return [...new Set(candidates.filter(Boolean))];
}

function isUnsupportedApiVersionError(statusCode, raw){
  if (statusCode !== 400) return false;
  const msg = String(raw || '').toLowerCase();
  return msg.includes('api version not supported');
}

export async function callAzureOpenAI({ baseUrl, apiKey, model, input, timeoutMs = 60000 }){
  if(!baseUrl || !apiKey) throw new Error('azure config missing');

  const bodyObj = { model, input };
  const versions = buildApiVersionCandidates();
  let lastErr = null;

  for (let i = 0; i < versions.length; i += 1) {
    const apiVersion = versions[i];

    // Build proper Azure OpenAI Responses API URL
    const url = new URL(baseUrl);
    // If baseUrl already contains /openai/ (e.g. from clawdbot config), keep it; otherwise add it
    if (!url.pathname.includes('/openai/')) {
      url.pathname = url.pathname.replace(/\/+$/, '') + '/openai/responses';
    } else {
      url.pathname = url.pathname.replace(/\/+$/, '') + '/responses';
    }
    url.searchParams.set('api-version', apiVersion);

    const { statusCode, body } = await request(url.toString(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'api-key': apiKey,
      },
      body: JSON.stringify(bodyObj),
      signal: AbortSignal.timeout(timeoutMs),
    });

    let raw = '';
    for await (const chunk of body) raw += chunk.toString();

    if (statusCode >= 400) {
      if (isUnsupportedApiVersionError(statusCode, raw) && i < versions.length - 1) {
        console.warn(`Azure OpenAI api-version ${apiVersion} unsupported, fallback to next candidate...`);
        lastErr = new Error(`Azure OpenAI HTTP ${statusCode}: ${raw.slice(0,500)}`);
        continue;
      }
      throw new Error(`Azure OpenAI HTTP ${statusCode}: ${raw.slice(0,500)}`);
    }

    const j = JSON.parse(raw);
    j._apiVersionUsed = apiVersion;
    return j;
  }

  throw lastErr || new Error('Azure OpenAI call failed for all API version candidates');
}

export function extractTextFromResponse(resp){
  // responses API: output -> content blocks
  const out = resp?.output;
  if(!Array.isArray(out)) return '';
  let s='';
  for(const item of out){
    const content = item?.content;
    if(!Array.isArray(content)) continue;
    for(const c of content){
      if(c?.type==='output_text' && typeof c.text==='string') s += c.text;
    }
  }
  return s.trim();
}
