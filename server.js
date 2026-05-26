/**
 * HyperFrames Studio — Backend Server
 * Node.js >= 22 required
 * 
 * Usage:
 *   npm install ws
 *   node server.js
 * 
 * Endpoints:
 *   GET  /              → serve studio UI
 *   POST /api/generate  → call Ollama + save HTML + render
 *   POST /api/render    → render existing index.html
 *   GET  /api/video     → stream MP4 output
 *   GET  /api/status    → server health
 *   WS   /ws            → real-time log stream
 */

const http        = require('http');
const fs          = require('fs');
const path        = require('path');
const { spawn }   = require('child_process');
const { WebSocketServer } = require('ws');
const comfy       = require('./comfyui_client');

// ── Config (แก้ได้) ──────────────────────────────────────────
const CONFIG = {
  port:        3737,
  projectDir:  path.resolve('./hf-project'),
  outputDir:   path.resolve('./hf-output'),
  ollamaHost:  'http://100.94.37.18:11434',
  ollamaModel: 'qwen3.6:35b',
  hfCmd:       'npx',
  hfArgs:      ['hyperframes'],
  // ComfyUI
  comfyHost:   '100.94.37.22',
  comfyPort:   8188,
  comfyModel:  'flux1-schnell-fp8.safetensors',
  // TTS
  ttsHost:     '100.94.37.22',
  ttsPort:     8189,
  ttsVoice:    'th-TH-PremwadeeNeural',
  ttsRate:     '+0%',
};
// ─────────────────────────────────────────────────────────────

// ── TTS client ────────────────────────────────────────────────
async function generateTTS(scenes, host, port, voice, rate) {
  const items = scenes.map(s => ({
    id:    `scene_${s.id}`,
    text:  s.narration,
    voice: voice || CONFIG.ttsVoice,
    rate:  rate  || CONFIG.ttsRate,
  }));

  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ items });
    const req  = http.request({
      hostname: host || CONFIG.ttsHost,
      port:     port || CONFIG.ttsPort,
      path:     '/tts/batch',
      method:   'POST',
      headers:  { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    }, res => {
      let raw = '';
      res.on('data', d => raw += d);
      res.on('end', () => {
        try { resolve(JSON.parse(raw)); }
        catch(e) { reject(new Error('TTS parse error: ' + e.message)); }
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

async function testTTS(host, port) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: host || CONFIG.ttsHost,
      port:     port || CONFIG.ttsPort,
      path:     '/health',
      method:   'GET',
    }, res => {
      let raw = '';
      res.on('data', d => raw += d);
      res.on('end', () => {
        try { resolve(JSON.parse(raw)); }
        catch(e) { resolve({ ok: false }); }
      });
    });
    req.setTimeout(3000, () => reject(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

// Ensure dirs exist
fs.mkdirSync(CONFIG.projectDir, { recursive: true });
fs.mkdirSync(CONFIG.outputDir,  { recursive: true });

// ── WebSocket broadcast ───────────────────────────────────────
const clients = new Set();

function broadcast(type, payload) {
  const msg = JSON.stringify({ type, ...payload, ts: new Date().toISOString() });
  for (const c of clients) {
    if (c.readyState === 1) c.send(msg);
  }
}

function logBroadcast(level, text) {
  console.log(`[${level.toUpperCase()}] ${text}`);
  broadcast('log', { level, text });
}

function progressBroadcast(step, state, detail, pct) {
  broadcast('progress', { step, state, detail, pct });
}

// ── Ollama helper ─────────────────────────────────────────────
function buildSystemPrompt(width, height, duration, fps) {
  return `You are an expert HyperFrames HTML composition author. Output will be rendered frame-by-frame into an MP4.

════════════════════════════════════════════════════
❌ FORBIDDEN — these CRASH the render
════════════════════════════════════════════════════
1. NO external URLs (no Google Fonts, no CDN) — headless Chrome has NO internet
2. NO CSS animation: / @keyframes / transition: — cannot be seeked
3. NO setInterval / setTimeout / requestAnimationFrame
4. NO Date.now() / Math.random() / performance.now()
5. window.__timelines MUST be an OBJECT not an array

════════════════════════════════════════════════════
✅ REQUIRED — missing any CRASHES render
════════════════════════════════════════════════════

RULE 1 — ROOT (compositionId must match __timelines key):
<div id="stage" data-composition-id="my-video" data-start="0" data-width="${width}" data-height="${height}">

RULE 2 — EVERY VISIBLE ELEMENT needs ALL of:
  class="clip"
  data-start="N"        ← exact second appears (NOT always 0)
  data-duration="N"     ← seconds visible
  data-track-index="N"  ← unique int starting 0
  style="position:absolute;..."

RULE 3 — GSAP from local only:
  <script src="http://localhost:3737/gsap.min.js"><\/script>

RULE 4 — window.__timelines MUST be OBJECT keyed by compositionId:
  ✅ CORRECT:  window.__timelines = {}; window.__timelines["my-video"] = masterTL;
  ❌ WRONG:    window.__timelines = [tl1, tl2];   ← ARRAY CRASHES

RULE 5 — window.__hf MUST be last in <script>:
  window.__hf = {
    duration: ${duration},
    seek(time) {
      window.__timelines["my-video"].seek(time, false);
    }
  };

════════════════════════════════════════════════════
MULTI-SCENE PATTERN (use ONE masterTL)
════════════════════════════════════════════════════
const masterTL = gsap.timeline({ paused: true });
// Scene 1 animations at absolute t=0
masterTL.to('#s1t', { opacity:1, y:0, duration:1.2 }, 0);
// Scene 2 animations at absolute t=10
masterTL.to('#s2t', { opacity:1, y:0, duration:1.2 }, 10);
// Scene 3 animations at absolute t=20
masterTL.to('#s3t', { opacity:1, y:0, duration:1.2 }, 20);

window.__timelines = {};
window.__timelines["my-video"] = masterTL;
window.__hf = { duration: ${duration}, seek(time){ masterTL.seek(time,false); } };

════════════════════════════════════════════════════
COMPLETE WORKING EXAMPLE (30s, 3 scenes)
════════════════════════════════════════════════════
<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<script src="http://localhost:3737/gsap.min.js"><\/script>
<style>
* { margin:0; padding:0; box-sizing:border-box; }
body { width:${width}px; height:${height}px; overflow:hidden; background:#111; font-family:Arial,sans-serif; }
</style>
</head>
<body>
<div id="stage" data-composition-id="my-video" data-start="0" data-width="${width}" data-height="${height}">
  <div class="clip" id="bg" data-start="0" data-duration="${duration}" data-track-index="0" style="position:absolute;inset:0;background:#1a0a00;"></div>
  <div class="clip" id="s1" data-start="0" data-duration="10" data-track-index="1" style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;">
    <h1 id="s1t" style="color:#fff;font-size:80px;opacity:0;">Scene One</h1>
  </div>
  <div class="clip" id="s2" data-start="10" data-duration="10" data-track-index="2" style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;">
    <h1 id="s2t" style="color:#fbbf24;font-size:80px;opacity:0;">Scene Two</h1>
  </div>
  <div class="clip" id="s3" data-start="20" data-duration="10" data-track-index="3" style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;">
    <h1 id="s3t" style="color:#a78bfa;font-size:80px;opacity:0;">Scene Three</h1>
  </div>
</div>
<script>
const masterTL = gsap.timeline({ paused: true });
masterTL.from('#s1t', { opacity:0, y:20, duration:0.35, ease:'power2.out' }, 0);
masterTL.from('#s2t', { opacity:0, y:20, duration:0.35, ease:'power2.out' }, 10);
masterTL.from('#s3t', { opacity:0, y:20, duration:0.35, ease:'power2.out' }, 20);

window.__timelines = {};
window.__timelines["my-video"] = masterTL;

window.__hf = {
  duration: ${duration},
  seek(time) {
    window.__timelines["my-video"].seek(time, false);
  }
};
<\/script>
</body>
</html>

Output ONLY the complete HTML. No explanation. No markdown fences. No <think> blocks.`;
}


async function callOllama(host, model, systemPrompt, userPrompt, numPredict = 32768, think = undefined) {
  return new Promise((resolve, reject) => {
    const url = new URL(`${host}/api/generate`);
    const bodyObj = {
      model,
      system: systemPrompt,
      prompt: userPrompt,
      stream: true,
      options: { temperature: 0.3, num_predict: numPredict }
    };
    if (think !== undefined) bodyObj.think = think;
    const body = JSON.stringify(bodyObj);

    const mod = url.protocol === 'https:' ? require('https') : require('http');
    const req = mod.request({
      hostname: url.hostname,
      port:     url.port || (url.protocol === 'https:' ? 443 : 80),
      path:     url.pathname,
      method:   'POST',
      headers:  { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    }, (res) => {
      let raw = '';
      let tokenCount = 0;
      res.on('data', chunk => {
        const lines = chunk.toString().split('\n').filter(l => l.trim());
        for (const line of lines) {
          try {
            const obj = JSON.parse(line);
            if (obj.response) {
              raw += obj.response;
              tokenCount++;
              if (tokenCount % 100 === 0) {
                logBroadcast('info', `  generating... ${tokenCount} tokens`);
                progressBroadcast('ollama', 'active', `${tokenCount} tokens`, 10 + Math.min(40, tokenCount / 80));
              }
            }
          } catch(e) {}
        }
      });
      res.on('end', () => resolve({ text: raw, tokens: tokenCount }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function extractHtml(raw) {
  let html = raw.trim();
  // Strip qwen3 thinking blocks <think>...</think>
  html = html.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  // Strip markdown fences
  const fence = html.match(/```(?:html)?\s*([\s\S]*?)```/i);
  if (fence) html = fence[1].trim();
  // Find HTML start
  const starts = ['<!DOCTYPE', '<!doctype', '<html', '<HTML'];
  for (const s of starts) {
    const i = html.indexOf(s);
    if (i > 0) { html = html.slice(i); break; }
  }
  return html;
}

// ── Post-process: cap transition durations ────────────────────
// Ollama มักเพิกเฉยต่อ timing instruction — fix ทีหลังแทน
// Rule: duration 0.4s–2.5s → 0.35s (fade/transition เท่านั้น)
//       >2.5s ปล่อยไว้ — hold duration หรือ Ken Burns
function fixAnimationDurations(html) {
  return html.replace(/\bduration\s*:\s*(\d+(?:\.\d+)?)/g, (match, val) => {
    const n = parseFloat(val);
    if (n >= 0.4 && n <= 2.5) return 'duration:0.35';
    return match;
  });
}

// ── HyperFrames render ────────────────────────────────────────
function runHyperframes(args, cwd) {
  return new Promise((resolve, reject) => {
    logBroadcast('info', `$ ${CONFIG.hfCmd} ${args.join(' ')}`);
    const proc = spawn(CONFIG.hfCmd, [...CONFIG.hfArgs, ...args], {
      cwd,
      shell: true,
      env: { ...process.env, FORCE_COLOR: '0' }
    });

    proc.stdout.on('data', d => {
      const text = d.toString().trim();
      if (text) logBroadcast('hf', text);
    });
    proc.stderr.on('data', d => {
      const text = d.toString().trim();
      if (text) logBroadcast('warn', text);
    });
    proc.on('close', code => {
      if (code === 0) resolve(code);
      else reject(new Error(`hyperframes exited with code ${code}`));
    });
    proc.on('error', reject);
  });
}

// ── Main pipeline ─────────────────────────────────────────────
async function runPipeline(opts) {
  const {
    prompt, width = 1920, height = 1080,
    duration = 30, fps = 30,
    ollamaHost  = CONFIG.ollamaHost,
    ollamaModel  = CONFIG.ollamaModel,
    comfyHost    = CONFIG.comfyHost,
    comfyPort    = CONFIG.comfyPort,
    comfyModel   = CONFIG.comfyModel,
    imageStyle   = 'flat',
  } = opts;
  const styleConfig = comfy.IMAGE_STYLES[imageStyle] || comfy.IMAGE_STYLES.flat;
  logBroadcast('info', `Image Style : ${styleConfig.label}`);

  // Always resolve to absolute paths
  const projectDir = path.resolve(opts.projectDir || CONFIG.projectDir);
  const outputDir  = path.resolve(opts.outputDir  || CONFIG.outputDir);
  const outFile    = path.join(outputDir, `output_${Date.now()}.mp4`);

  logBroadcast('info', `Project Dir : ${projectDir}`);
  logBroadcast('info', `Output Dir  : ${outputDir}`);
  logBroadcast('info', `Output File : ${outFile}`);

  try {
    // ── Step 1: Ollama — สร้างสคริปต์ + scene list ──
    progressBroadcast('ollama', 'active', 'สร้างสคริปต์...', 5);
    logBroadcast('accent', `📡 เรียก Ollama: ${ollamaModel}`);

    const sceneCount = Math.ceil(duration / 10);
    const sceneSec   = Math.floor(duration / sceneCount);

    const scriptPrompt = `Write a Thai educational YouTube video script as JSON only.
Topic: "${prompt}"
Scenes: exactly ${sceneCount} scenes, ${sceneSec}s each (total ${duration}s).
Visual style: ${styleConfig.label} — ${styleConfig.positive.split(',').slice(0,3).join(',')}

Output ONLY this JSON structure, no explanation, no markdown, no <think>:
{"title":"Thai title","scenes":[{"id":1,"startTime":0,"duration":${sceneSec},"narration":"Thai text","imagePrompt":"English scene description in ${styleConfig.label} style, no text in image"},{"id":2,"startTime":${sceneSec},"duration":${sceneSec},"narration":"...","imagePrompt":"..."}]}

Rules:
- narration: Thai, 30-38 words per scene — อธิบายให้ครบใจความ ไม่ห้วน ไม่ยาวเกิน อ่านได้สบายใน 10 วินาที
- imagePrompt: English only, describe visual scene in ${styleConfig.label} style specifically
- Continue pattern for all ${sceneCount} scenes
- Output must be valid complete JSON`;

    const t0 = Date.now();
    // think:false — qwen3 ไม่ต้องคิด output JSON ตรงๆ เลย
    const { text: scriptRaw } = await callOllama(ollamaHost, ollamaModel, '', scriptPrompt, 16384, false);
    const elapsed1 = ((Date.now() - t0) / 1000).toFixed(1);
    logBroadcast('success', `✓ Script เสร็จ ใน ${elapsed1}s`);

    // Parse JSON script
    let script;
    try {
      const clean = scriptRaw
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .replace(/```json|```/g, '')
        .trim();
      // หา JSON object ที่ใหญ่ที่สุด
      let jsonMatch = clean.match(/\{[\s\S]*\}/);
      // Fallback: qwen3 บางครั้งเก็บ JSON ไว้ใน <think> block ทั้งหมด
      // ให้หาใน raw text (รวม think) แทน
      if (!jsonMatch) {
        logBroadcast('warn', '⚠ JSON ไม่พบหลังตัด think — ค้นใน raw text...');
        const rawClean = scriptRaw.replace(/```json|```/g, '').trim();
        jsonMatch = rawClean.match(/\{[\s\S]*\}/);
      }
      if (!jsonMatch) throw new Error('ไม่พบ JSON ใน response');
      let jsonStr = jsonMatch[0];
      // ถ้า JSON ถูกตัดกลางคัน ให้พยายาม repair
      try {
        script = JSON.parse(jsonStr);
      } catch(e) {
        // ลอง close array และ object ที่ยังเปิดอยู่
        logBroadcast('warn', '⚠ JSON ไม่สมบูรณ์ — พยายาม repair...');
        const openBraces   = (jsonStr.match(/\{/g)||[]).length - (jsonStr.match(/\}/g)||[]).length;
        const openBrackets = (jsonStr.match(/\[/g)||[]).length - (jsonStr.match(/\]/g)||[]).length;
        // ตัด scene ที่ค้างอยู่ออก (ตัดถึง comma สุดท้ายที่สมบูรณ์)
        const lastComplete = jsonStr.lastIndexOf('},');
        if (lastComplete > 0) jsonStr = jsonStr.slice(0, lastComplete + 1);
        jsonStr += ']}'.repeat(Math.max(0, openBrackets)) + '}'.repeat(Math.max(0, openBraces - openBrackets));
        script = JSON.parse(jsonStr);
        logBroadcast('warn', `⚠ Repair สำเร็จ — ได้ ${script.scenes?.length || 0} scenes`);
      }
    } catch(e) {
      throw new Error('Ollama ส่ง JSON ผิดรูปแบบ: ' + e.message);
    }

    const scenes = script.scenes || [];
    if (!scenes.length) throw new Error('ไม่มี scenes ใน script');

    logBroadcast('accent', `📋 Script: "${script.title}" — ${scenes.length} scenes`);
    scenes.forEach((s, i) => logBroadcast('info', `  Scene ${i+1}: ${s.narration?.slice(0,50)}...`));
    progressBroadcast('ollama', 'done', `${scenes.length} scenes`, 20);

    // ── Step 1.5: TTS — generate เสียงพากย์แต่ละ scene ──
    const ttsHost  = opts.ttsHost  || CONFIG.ttsHost;
    const ttsPort  = opts.ttsPort  || CONFIG.ttsPort;
    const ttsVoice = opts.ttsVoice || CONFIG.ttsVoice;
    const ttsRate  = opts.ttsRate  || CONFIG.ttsRate;
    const audioDir = path.join(projectDir, 'audio');
    const audioPaths = [];
    fs.mkdirSync(audioDir, { recursive: true });

    logBroadcast('accent', `🔊 TTS: generate ${scenes.length} เสียง`);
    try {
      const ttsResult = await generateTTS(scenes, ttsHost, ttsPort, ttsVoice, ttsRate);
      for (const r of ttsResult.results || []) {
        if (r.ok && r.audio_base64) {
          const audioFile = path.join(audioDir, `${r.id}.mp3`);
          fs.writeFileSync(audioFile, Buffer.from(r.audio_base64, 'base64'));
          audioPaths.push({ sceneId: r.id, path: audioFile, filename: `${r.id}.mp3`, duration: r.duration_hint });
          logBroadcast('success', `  ✓ ${r.id} → ${r.duration_hint}s`);
        } else {
          logBroadcast('warn', `  ⚠ ${r.id} TTS ล้มเหลว: ${r.error}`);
          audioPaths.push({ sceneId: r.id, path: null, filename: null, duration: null });
        }
      }
      logBroadcast('success', `✓ TTS เสร็จ ${audioPaths.filter(a=>a.path).length}/${scenes.length} ไฟล์`);
    } catch(ttsErr) {
      logBroadcast('warn', `⚠ TTS server เชื่อมต่อไม่ได้: ${ttsErr.message} — render ต่อโดยไม่มีเสียง`);
    }

    // ── Step 2: ComfyUI — generate ภาพแต่ละ scene ──
    progressBroadcast('html', 'active', 'generate ภาพ...', 22);
    logBroadcast('accent', `🎨 ComfyUI: generate ${scenes.length} ภาพ`);

    const sceneDir   = path.join(projectDir, 'scenes');
    const imagePaths = [];

    for (let i = 0; i < scenes.length; i++) {
      const scene = scenes[i];
      progressBroadcast('html', 'active', `ภาพ ${i+1}/${scenes.length}...`, 22 + (i / scenes.length) * 28);
      logBroadcast('info', `🖼 Scene ${i+1}: ${scene.imagePrompt?.slice(0, 60)}...`);

      try {
        const imgPath = await comfy.generateSceneImage({
          prompt:    scene.imagePrompt,
          width:     1280,
          height:    720,
          outputDir: sceneDir,
          model:     comfyModel,
          host:      comfyHost,
          port:      comfyPort,
          style:     imageStyle,
          onProgress: msg => logBroadcast('info', `  ${msg}`)
        });
        imagePaths.push({ sceneId: i+1, path: imgPath, filename: path.basename(imgPath) });
        logBroadcast('success', `  ✓ Scene ${i+1} → ${path.basename(imgPath)}`);
      } catch(imgErr) {
        logBroadcast('warn', `  ⚠ Scene ${i+1} ล้มเหลว: ${imgErr.message} — ใช้ placeholder`);
        imagePaths.push({ sceneId: i+1, path: null, filename: null });
      }
    }

    progressBroadcast('html', 'done', `${imagePaths.filter(p=>p.path).length}/${scenes.length} ภาพ`, 50);

    // ── Step 3: Ollama — สร้าง HyperFrames HTML ──
    progressBroadcast('lint', 'active', 'สร้าง composition...', 52);
    logBroadcast('accent', `📝 สร้าง HyperFrames composition`);

    // สร้าง scene info + audio info สำหรับ prompt
    const sceneInfo = scenes.map((s, i) => {
      const img   = imagePaths[i];
      const audio = audioPaths[i];
      const audioInfo = audio?.filename ? `,audio="audio/${audio.filename}",dur=${audio.duration}s` : '';
      return `S${i+1}(t=${s.startTime}-${s.startTime+s.duration}):img="${img?.filename||'placeholder'}"${audioInfo},txt="${s.narration}"`;
    }).join('\n');

    const hasAudio = audioPaths.some(a => a?.path);

    const htmlSystemPrompt = buildSystemPrompt(width, height, duration, fps);
    const htmlUserPrompt = `Create a HyperFrames HTML for "${script.title}" (${sceneCount} scenes, ${duration}s total, ${sceneSec}s each).

SCENES (S=start, D=${sceneSec}):
${sceneInfo}

COPY THIS EXACT STRUCTURE per scene (replace S with scene start, N with track index, fill in filenames and text):

<!-- image -->
<img class="clip" src="scenes/FILE" data-start="S" data-duration="${sceneSec}" data-track-index="N" style="position:absolute;width:100%;height:100%;object-fit:cover">
<!-- subtitle — data-duration MUST be ${sceneSec}, NEVER shorter -->
<div class="clip" id="subN" data-start="S" data-duration="${sceneSec}" data-track-index="N" style="position:absolute;bottom:60px;width:100%;text-align:center;opacity:0;color:#fff;font-size:34px;text-shadow:0 2px 8px rgba(0,0,0,.85);padding:0 60px">NARRATION</div>
${hasAudio ? `<!-- audio -->\n<audio class="clip" src="audio/FILE" data-start="S" data-duration="${sceneSec}" data-track-index="N">` : ''}

GSAP in ONE masterTL — copy this pattern per scene:
masterTL.fromTo('img selector', {scale:1,transformOrigin:'center center'}, {scale:1.1,duration:${sceneSec},ease:'none'}, S);
masterTL.from('#subN', {opacity:0,y:15,duration:0.35,ease:'power2.out'}, S);
masterTL.to('#subN',   {opacity:0,    duration:0.35,ease:'power2.in'},  S+${sceneSec}-0.4);

END with:
window.__timelines={};window.__timelines["my-video"]=masterTL;
window.__hf={duration:${duration},seek(t){masterTL.seek(t,false);}};

Output ONLY complete HTML. No comments. No blank lines.`;

    const { text: htmlRaw, tokens: htmlTokens } = await callOllama(ollamaHost, ollamaModel, htmlSystemPrompt, htmlUserPrompt);
    logBroadcast('success', `✓ HTML generate เสร็จ — ${htmlTokens} tokens`);

    let html = extractHtml(htmlRaw);
    html = fixAnimationDurations(html);
    logBroadcast('info', '✓ ปรับ animation durations → 0.35s');
    if (!html.includes('id="stage"')) logBroadcast('warn', '⚠ ไม่พบ stage div');

    // ── Safety inject: ถ้า window.__hf หายไป (token cutoff) ให้ inject ก่อน </script> สุดท้าย
    if (!html.includes('window.__hf')) {
      logBroadcast('warn', '⚠ ไม่พบ window.__hf — inject อัตโนมัติ');
      const inject = `
window.__timelines=window.__timelines||{};
if(!window.__timelines["my-video"]&&typeof masterTL!=="undefined")window.__timelines["my-video"]=masterTL;
window.__hf={duration:${duration},seek(t){const tl=window.__timelines["my-video"];if(tl)tl.seek(t,false);}};`;
      // แทรกก่อน </script> สุดท้าย
      html = html.replace(/<\/script>\s*<\/body>/, inject + '\n</script>\n</body>');
      // ถ้าไม่มี </script></body> ให้แทรกก่อน </body>
      if (!html.includes(inject)) {
        html = html.replace(/<\/body>/, `<script>${inject}</script>\n</body>`);
      }
    }

    progressBroadcast('lint', 'done', `${html.length.toLocaleString()} chars`, 65);
    broadcast('html', { content: html });

    // ── Step 4: Save ──
    fs.mkdirSync(projectDir, { recursive: true });
    const htmlPath = path.join(projectDir, 'index.html');
    fs.writeFileSync(htmlPath, html, 'utf8');
    logBroadcast('success', `✓ บันทึก: ${htmlPath}`);

    // ── Step 5: Lint ──
    try {
      await runHyperframes(['lint'], projectDir);
      logBroadcast('success', '✓ Lint ผ่าน');
    } catch(e) {
      logBroadcast('warn', `⚠ Lint: ${e.message} — render ต่อ`);
    }

    // ── Step 6: Render ──
    progressBroadcast('render', 'active', 'กำลัง render...', 75);
    logBroadcast('accent', `🎬 Render → ${outFile}`);

    fs.mkdirSync(outputDir, { recursive: true });
    await runHyperframes(['render', '--output', outFile], projectDir);

    if (!fs.existsSync(outFile)) throw new Error('ไม่พบไฟล์ output หลัง render');

    const stat   = fs.statSync(outFile);
    const sizeMb = (stat.size / 1024 / 1024).toFixed(1);
    progressBroadcast('render', 'done', `${sizeMb} MB`, 95);

    // ── Done ──
    progressBroadcast('done', 'done', 'เสร็จสิ้น!', 100);
    broadcast('done', { outputFile: outFile, sizeMb });
    logBroadcast('success', `✅ เสร็จสิ้น! ${outFile} (${sizeMb} MB)`);
    try {
      await runHyperframes(['lint'], projectDir);
      logBroadcast('success', '✓ Lint ผ่าน');
    } catch(e) {
      logBroadcast('warn', `⚠ Lint warning: ${e.message} — render ต่อ`);
    }

  } catch (err) {
    broadcast('error', { message: err.message });
    logBroadcast('error', `✗ Pipeline ล้มเหลว: ${err.message}`);
  }
}

// ── HTTP server ───────────────────────────────────────────────
const STUDIO_HTML = path.resolve('./hyperframes-studio.html');
const GSAP_JS     = path.resolve('./gsap.min.js');

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://localhost`);

  // CORS
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  // ── GET / → serve UI ──
  if (req.method === 'GET' && url.pathname === '/') {
    if (fs.existsSync(STUDIO_HTML)) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      fs.createReadStream(STUDIO_HTML).pipe(res);
    } else {
      res.writeHead(404); res.end('hyperframes-studio.html not found');
    }
    return;
  }

  // ── GET /gsap.min.js → serve GSAP locally ──
  if (req.method === 'GET' && url.pathname === '/gsap.min.js') {
    if (fs.existsSync(GSAP_JS)) {
      res.writeHead(200, { 'Content-Type': 'application/javascript', 'Cache-Control': 'public,max-age=86400' });
      fs.createReadStream(GSAP_JS).pipe(res);
    } else {
      res.writeHead(404); res.end('gsap.min.js not found — copy it next to server.js');
    }
    return;
  }

  // ── GET /api/tts/test ──
  if (req.method === 'GET' && url.pathname === '/api/tts/test') {
    const host = url.searchParams.get('host') || CONFIG.ttsHost;
    const port = parseInt(url.searchParams.get('port') || CONFIG.ttsPort);
    testTTS(host, port).then(result => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    }).catch(e => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    });
    return;
  }

  // ── GET /api/comfy/test ──
  if (req.method === 'GET' && url.pathname === '/api/comfy/test') {
    const host = url.searchParams.get('host') || CONFIG.comfyHost;
    const port = parseInt(url.searchParams.get('port') || CONFIG.comfyPort);
    comfy.testConnection(host, port).then(result => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    }).catch(e => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    });
    return;
  }

  // ── GET /api/comfy/models ──
  if (req.method === 'GET' && url.pathname === '/api/comfy/models') {
    const host = url.searchParams.get('host') || CONFIG.comfyHost;
    const port = parseInt(url.searchParams.get('port') || CONFIG.comfyPort);
    comfy.getModels(host, port).then(models => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models }));
    }).catch(e => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [], error: e.message }));
    });
    return;
  }

  // ── GET /api/status ──
  if (req.method === 'GET' && url.pathname === '/api/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, config: CONFIG }));
  }

  // ── GET /api/video ──
  if (req.method === 'GET' && url.pathname === '/api/video') {
    const file = url.searchParams.get('file');
    if (!file || !fs.existsSync(file)) {
      res.writeHead(404); return res.end('video not found');
    }
    const stat = fs.statSync(file);
    const range = req.headers.range;
    if (range) {
      const [startStr, endStr] = range.replace(/bytes=/, '').split('-');
      const start = parseInt(startStr, 10);
      const end   = endStr ? parseInt(endStr, 10) : stat.size - 1;
      res.writeHead(206, {
        'Content-Range':  `bytes ${start}-${end}/${stat.size}`,
        'Accept-Ranges':  'bytes',
        'Content-Length': end - start + 1,
        'Content-Type':   'video/mp4',
      });
      fs.createReadStream(file, { start, end }).pipe(res);
    } else {
      res.writeHead(200, { 'Content-Length': stat.size, 'Content-Type': 'video/mp4' });
      fs.createReadStream(file).pipe(res);
    }
    return;
  }

  // ── POST /api/generate (full pipeline) ──
  if (req.method === 'POST' && url.pathname === '/api/generate') {
    let body = '';
    req.on('data', d => body += d);
    req.on('end', () => {
      let opts = {};
      try { opts = JSON.parse(body); } catch(e) {}
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, message: 'pipeline started' }));
      runPipeline(opts).catch(console.error);
    });
    return;
  }

  // ── POST /api/render (render only) ──
  if (req.method === 'POST' && url.pathname === '/api/render') {
    let body = '';
    req.on('data', d => body += d);
    req.on('end', () => {
      let opts = {};
      try { opts = JSON.parse(body); } catch(e) {}

      // Always resolve to absolute paths
      const projectDir = path.resolve(opts.projectDir || CONFIG.projectDir);
      const outputDir  = path.resolve(opts.outputDir  || CONFIG.outputDir);
      const outFile    = path.join(outputDir, `output_${Date.now()}.mp4`);

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, message: 'render started' }));

      fs.mkdirSync(outputDir, { recursive: true });
      progressBroadcast('render', 'active', 'กำลัง render...', 75);
      logBroadcast('info', `Project Dir : ${projectDir}`);
      logBroadcast('info', `Output File : ${outFile}`);
      logBroadcast('accent', `🎬 Render → ${outFile}`);

      runHyperframes(['render', '--output', outFile], projectDir)
        .then(() => {
          const stat   = fs.statSync(outFile);
          const sizeMb = (stat.size / 1024 / 1024).toFixed(1);
          progressBroadcast('done', 'done', `${sizeMb} MB`, 100);
          broadcast('done', { outputFile: outFile, sizeMb });
          logBroadcast('success', `✅ เสร็จ: ${outFile} (${sizeMb} MB)`);
        })
        .catch(err => {
          broadcast('error', { message: err.message });
          logBroadcast('error', `✗ ${err.message}`);
        });
    });
    return;
  }

  res.writeHead(404); res.end('Not found');
});

// ── WebSocket ─────────────────────────────────────────────────
const wss = new WebSocketServer({ server });
wss.on('connection', (ws) => {
  clients.add(ws);
  ws.send(JSON.stringify({ type: 'connected', ts: new Date().toISOString() }));
  logBroadcast('accent', '🔌 UI เชื่อมต่อแล้ว');
  ws.on('close', () => clients.delete(ws));
  ws.on('error', () => clients.delete(ws));
});

// ── Start ─────────────────────────────────────────────────────
server.listen(CONFIG.port, '0.0.0.0', () => {
  console.log('');
  console.log('╔════════════════════════════════════════╗');
  console.log('║   HyperFrames Studio Server            ║');
  console.log(`║   http://localhost:${CONFIG.port}               ║`);
  console.log('╚════════════════════════════════════════╝');
  console.log('');
  console.log(`Project Dir : ${CONFIG.projectDir}`);
  console.log(`Output Dir  : ${CONFIG.outputDir}`);
  console.log(`Ollama Host : ${CONFIG.ollamaHost}`);
  console.log(`Model       : ${CONFIG.ollamaModel}`);
  console.log('');
});

process.on('SIGINT', () => { console.log('\nStopping...'); process.exit(0); });
