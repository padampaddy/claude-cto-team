// Image mockups through OpenRouter's image models (default: Google Nano Banana 3).
import fs from 'node:fs';
import path from 'node:path';

export const MOCKUP_MODEL = 'google/gemini-nano-banana-3';
const KEY_NAMES = ['OPENROUTER_API_KEY', 'OPEN_ROUTER_API_KEY'];
const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };

/** The OpenRouter key: from the environment, else from the project's .env files. Never printed. */
export function openRouterKey(projectRoot) {
  for (const k of KEY_NAMES) if (process.env[k]) return process.env[k];
  for (const f of ['.env.local', '.env', 'apps/backend/.env']) {
    let text;
    try { text = fs.readFileSync(path.join(projectRoot, f), 'utf8'); } catch { continue; }
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^\s*(?:export\s+)?([A-Z_]+)\s*=\s*(.*)$/);
      if (m && KEY_NAMES.includes(m[1])) {
        const v = m[2].trim().replace(/^(['"])(.*)\1$/, '$2');
        if (v) return v;
      }
    }
  }
  return null;
}

const dataUri = (file) => {
  const mime = MIME[path.extname(file).toLowerCase()];
  if (!mime) throw new Error(`reference images must be png, jpg, webp or gif: ${file}`);
  return `data:${mime};base64,${fs.readFileSync(file).toString('base64')}`;
};

/**
 * Generates one mockup image and writes it to `out`.
 * refs: screenshots of the current product, so the mockup matches its look.
 */
export async function generateMockup({ prompt, refs = [], out, model = MOCKUP_MODEL, aspect, key }) {
  const brief = [
    'Create a high-fidelity UI mockup image of a software product screen.',
    'Make it look like a real product screenshot: crisp, legible text, real copy (no lorem ipsum), consistent spacing, no device frame, no annotations unless asked.',
    refs.length ? 'Match the visual style, colours, typography and components of the attached screenshots of the existing product.' : '',
    '',
    prompt,
  ].filter((l, i) => l || i === 3).join('\n');
  const content = [{ type: 'text', text: brief }, ...refs.map((f) => ({ type: 'image_url', image_url: { url: dataUri(f) } }))];
  const body = { model, messages: [{ role: 'user', content }], modalities: ['image', 'text'] };
  if (aspect) body.image_config = { aspect_ratio: aspect };
  const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'X-Title': 'CTO Team board' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(300000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`OpenRouter ${res.status}: ${json.error?.message || res.statusText}`);
  const msg = json.choices?.[0]?.message;
  const url = msg?.images?.[0]?.image_url?.url;
  if (!url) throw new Error(`the model returned no image${msg?.content ? `: ${String(msg.content).slice(0, 300)}` : ''}`);
  const m = url.match(/^data:image\/(\w+);base64,(.+)$/s);
  const buf = m ? Buffer.from(m[2], 'base64') : Buffer.from(await (await fetch(url)).arrayBuffer());
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, buf);
  return { out, bytes: buf.length, model: json.model || model, cost: json.usage?.cost };
}
