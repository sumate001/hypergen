# HyperFrames Studio v3

Full automated pipeline: Prompt → Ollama script → ComfyUI images → HyperFrames render → MP4

## โครงสร้างไฟล์

```
hyperframes-studio/
├── server.js                 ← Node.js backend (orchestrator หลัก)
├── comfyui_client.js         ← ComfyUI API client
├── hyperframes-studio.html   ← Web UI
├── gsap.min.js               ← GSAP library (serve ไว้ใช้ตอน render)
├── package.json
└── README.md
```

## Requirements

- Node.js >= 22
- FFmpeg
- HyperFrames CLI (`npm install -g hyperframes`)
- Ollama บน `100.94.37.18:11434`
- ComfyUI บน `100.94.37.22:8188`
- Flux model: `flux1-schnell-fp8.safetensors`

## ติดตั้ง

```bash
# 1. Install dependencies
npm install

# 2. Install HyperFrames
npm install -g hyperframes

# 3. Install FFmpeg (macOS)
brew install ffmpeg

# 4. ดาวน์โหลด Flux model บนเครื่อง ComfyUI
cd ~/ComfyUI/models/checkpoints
wget "https://huggingface.co/Comfy-Org/flux1-schnell/resolve/main/flux1-schnell-fp8.safetensors"
```

## รัน

```bash
node server.js
```

เปิด browser → http://localhost:3737

## ขั้นตอนการใช้งาน

1. กดปุ่ม 🔄 ข้าง Ollama Host → โหลด model list
2. กดปุ่ม 🔄 ข้าง ComfyUI Host → เช็ค ComfyUI และโหลด model list
3. พิมพ์ prompt เช่น:
   `วิดีโอ YouTube เรื่องจุดกำเนิดของกาแฟ 30 วินาที flat illustration subtitle ภาษาไทย`
4. กด **Generate & Render**
5. รอ pipeline ทำงาน (~5-10 นาที)
6. ดูวิดีโอใน tab Video

## Pipeline

```
Prompt
  → Ollama: สร้าง script JSON (scenes + imagePrompts)
  → ComfyUI: generate ภาพแต่ละ scene (Flux Schnell FP8, 1280x720)
  → Ollama: สร้าง HyperFrames HTML (Ken Burns + subtitle)
  → hyperframes render → MP4 (1920x1080)
```

## Config (แก้ใน server.js)

```js
const CONFIG = {
  port:        3737,
  ollamaHost:  'http://100.94.37.18:11434',
  ollamaModel: 'qwen3.6:35b',
  comfyHost:   '100.94.37.22',
  comfyPort:   8188,
  comfyModel:  'flux1-schnell-fp8.safetensors',
};
```

## หมายเหตุ ComfyUI

- ต้องเปิด ComfyUI ด้วย `--listen 0.0.0.0`
- RTX 3080 10GB: ใช้ Schnell FP8 (6-7GB VRAM, ~5-10 วิ/ภาพ)
- A5000 24GB: ใช้ Dev FP8 ได้ (คุณภาพสูงกว่า)
