/**
 * ComfyUI Client — dynamic host/port support
 * ใช้กับ Flux.1 Dev หรือ SDXL
 */

const http  = require('http');
const fs    = require('fs');
const path  = require('path');
const { randomUUID } = require('crypto');

const DEFAULT_HOST = process.env.COMFY_HOST || '100.94.37.22';
const DEFAULT_PORT = parseInt(process.env.COMFY_PORT || '8188');
const CLIENT_ID    = randomUUID();

// ── HTTP helper (รับ host/port ได้ทุก call) ───────────
function comfyRequest(method, endpoint, body, host = DEFAULT_HOST, port = DEFAULT_PORT) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req  = http.request({
      hostname: host, port, path: endpoint, method,
      headers: {
        'Content-Type': 'application/json',
        ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {})
      }
    }, res => {
      let raw = '';
      res.on('data', d => raw += d);
      res.on('end', () => { try { resolve(JSON.parse(raw)); } catch(e) { resolve(raw); } });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function downloadFile(endpoint, destPath, host = DEFAULT_HOST, port = DEFAULT_PORT) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: host, port, path: endpoint, method: 'GET' }, res => {
      const ws = fs.createWriteStream(destPath);
      res.pipe(ws);
      ws.on('finish', () => resolve(destPath));
      ws.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

// ── Style presets ─────────────────────────────────────
const IMAGE_STYLES = {
  flat: {
    label: 'Flat Illustration',
    positive: 'flat illustration style, vector art, clean bold outlines, vibrant colors, simple shapes, Kurzgesagt style, 2D flat design',
    negative: 'photorealistic, photo, 3D, realistic, blurry, dark, ugly, watermark, text, signature',
  },
  anime: {
    label: 'Anime / Ghibli',
    positive: 'anime illustration, Studio Ghibli style, cel shading, vibrant colors, detailed background, Japanese animation, beautiful scenery, cinematic lighting',
    negative: 'photorealistic, 3D render, ugly, watermark, text, dark, gritty',
  },
  manga: {
    label: 'Manga (ขาวดำ)',
    positive: 'manga style, black and white ink, screen tone, bold outlines, dramatic shading, Japanese manga, expressive character, comic panel',
    negative: 'color, photorealistic, 3D, blurry, watermark, text overlay',
  },
  cartoon: {
    label: 'Western Cartoon',
    positive: 'cartoon style, thick black outlines, vibrant flat colors, Disney style, 2D animation, bold shapes, expressive, fun',
    negative: 'photorealistic, 3D realistic, dark, ugly, watermark, text',
  },
  watercolor: {
    label: 'Watercolor',
    positive: 'watercolor painting, soft wet brushstrokes, pastel colors, artistic, impressionistic, paper texture, delicate, loose style',
    negative: 'photorealistic, sharp hard edges, 3D, dark, ugly, watermark, text',
  },
  retro: {
    label: 'Retro 80s Anime',
    positive: 'retro anime style, 1980s Japanese animation, vintage, limited color palette, film grain, classic anime aesthetic, nostalgic',
    negative: 'modern style, 3D, photorealistic, watermark, text',
  },
};

// ── Build Flux workflow ───────────────────────────────
function buildFluxWorkflow(prompt, width = 1280, height = 720, seed = -1, model = 'flux1-schnell-fp8.safetensors', style = 'flat') {
  const actualSeed  = seed < 0 ? Math.floor(Math.random() * 2**32) : seed;
  const styleConfig = IMAGE_STYLES[style] || IMAGE_STYLES.flat;
  const fullPrompt  = [prompt, styleConfig.positive, 'no text', 'no watermark', '4K'].join(', ');
  const negPrompt   = styleConfig.negative;

  return {
    "1": { "class_type": "CheckpointLoaderSimple", "inputs": { "ckpt_name": model } },
    "2": { "class_type": "CLIPTextEncode",         "inputs": { "clip": ["1",1], "text": fullPrompt } },
    "3": { "class_type": "CLIPTextEncode",         "inputs": { "clip": ["1",1], "text": negPrompt } },
    "4": { "class_type": "EmptyLatentImage",        "inputs": { "width": width, "height": height, "batch_size": 1 } },
    "5": {
      "class_type": "KSampler",
      "inputs": {
        "model": ["1",0], "positive": ["2",0], "negative": ["3",0], "latent_image": ["4",0],
        "seed": actualSeed,
        "steps": 4,          // Schnell ใช้แค่ 4 steps
        "cfg": 1.0,          // Schnell ใช้ cfg=1
        "sampler_name": "euler",
        "scheduler": "simple",
        "denoise": 1.0
      }
    },
    "6": { "class_type": "VAEDecode", "inputs": { "samples": ["5",0], "vae": ["1",2] } },
    "7": { "class_type": "SaveImage", "inputs": { "images": ["6",0], "filename_prefix": "hf_scene" } }
  };
}

// ── Queue + poll จนเสร็จ ──────────────────────────────
async function queueAndWait(workflow, timeoutMs = 300000, onProgress, host = DEFAULT_HOST, port = DEFAULT_PORT) {
  const queued = await comfyRequest('POST', '/prompt', { client_id: CLIENT_ID, prompt: workflow }, host, port);
  if (!queued.prompt_id) throw new Error('ComfyUI queue failed: ' + JSON.stringify(queued));

  const promptId = queued.prompt_id;
  if (onProgress) onProgress(`📋 Queued: ${promptId.slice(0,8)}...`);

  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    await sleep(2000);
    const history = await comfyRequest('GET', `/history/${promptId}`, null, host, port);
    if (history[promptId]) {
      const result = history[promptId];
      if (result.status?.status_str === 'error')
        throw new Error('ComfyUI error: ' + JSON.stringify(result.status?.messages || []));
      if (result.outputs) {
        const images = Object.values(result.outputs).flatMap(o => o.images || []);
        return { promptId, images };
      }
    }
    try {
      const queue   = await comfyRequest('GET', '/queue', null, host, port);
      const running = (queue.queue_running || []).some(q => q[1] === promptId);
      const pending = (queue.queue_pending || []).length;
      if (onProgress) onProgress(`⏳ ${running ? 'กำลัง generate...' : `รอใน queue (${pending} งาน)`}`);
    } catch(e) {}
  }
  throw new Error(`ComfyUI timeout หลัง ${timeoutMs/1000}s`);
}

async function downloadOutputs(images, destDir, host = DEFAULT_HOST, port = DEFAULT_PORT) {
  fs.mkdirSync(destDir, { recursive: true });
  const paths = [];
  for (const img of images) {
    const ep   = `/view?filename=${encodeURIComponent(img.filename)}&subfolder=${encodeURIComponent(img.subfolder||'')}&type=${img.type||'output'}`;
    const dest = path.join(destDir, img.filename);
    await downloadFile(ep, dest, host, port);
    paths.push(dest);
  }
  return paths;
}

// ── Main export: generate scene image ────────────────
async function generateSceneImage(opts) {
  const {
    prompt, width = 1920, height = 1080, seed = -1,
    outputDir, model, onProgress = () => {},
    host = DEFAULT_HOST, port = DEFAULT_PORT,
    style = 'flat',
  } = opts;

  onProgress(`🎨 "${prompt.slice(0, 60)}..."`);
  const workflow         = buildFluxWorkflow(prompt, width, height, seed, model || 'flux1-dev.safetensors', style);
  const { images }       = await queueAndWait(workflow, 300000, onProgress, host, port);
  if (!images.length)      throw new Error('ComfyUI ไม่มี output images');
  const paths            = await downloadOutputs(images, outputDir, host, port);
  onProgress(`✓ ${path.basename(paths[0])}`);
  return paths[0];
}

// ── Test connection ───────────────────────────────────
async function testConnection(host = DEFAULT_HOST, port = DEFAULT_PORT) {
  try {
    const stats = await comfyRequest('GET', '/system_stats', null, host, port);
    return { ok: true, stats };
  } catch(e) {
    return { ok: false, error: e.message };
  }
}

// ── Get available models ──────────────────────────────
async function getModels(host = DEFAULT_HOST, port = DEFAULT_PORT) {
  try {
    const info  = await comfyRequest('GET', '/object_info/CheckpointLoaderSimple', null, host, port);
    return info?.CheckpointLoaderSimple?.input?.required?.ckpt_name?.[0] || [];
  } catch(e) {
    return [];
  }
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

module.exports = { generateSceneImage, testConnection, getModels, buildFluxWorkflow, IMAGE_STYLES, DEFAULT_HOST, DEFAULT_PORT };
