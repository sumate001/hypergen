"""
TTS Server — Edge TTS สำหรับ HyperFrames Studio
รันบน Windows เครื่องเดียวกับ ComfyUI

ติดตั้ง:
    pip install edge-tts flask

รัน:
    python tts_server.py

Endpoints:
    GET  /voices              → รายการ voice ทั้งหมด
    GET  /voices/thai         → เฉพาะ voice ภาษาไทย
    POST /tts                 → แปลง text → mp3
    GET  /health              → health check
"""

import asyncio
import base64
import io
import json
import os
import tempfile
from flask import Flask, request, jsonify, send_file
import edge_tts

app = Flask(__name__)

# ── Default config ─────────────────────────────────────
DEFAULT_VOICE = 'th-TH-PremwadeeNeural'
DEFAULT_RATE  = '+0%'    # ความเร็ว: -50% ถึง +100%
DEFAULT_PITCH = '+0Hz'   # ระดับเสียง: -50Hz ถึง +50Hz

# ── Health check ───────────────────────────────────────
@app.route('/health', methods=['GET'])
def health():
    return jsonify({ 'ok': True, 'service': 'tts-server', 'version': '1.0' })

# ── List all voices ────────────────────────────────────
@app.route('/voices', methods=['GET'])
def list_voices():
    async def _get():
        return await edge_tts.list_voices()
    voices = asyncio.run(_get())
    return jsonify({ 'voices': voices, 'count': len(voices) })

# ── List Thai voices only ──────────────────────────────
@app.route('/voices/thai', methods=['GET'])
def list_thai_voices():
    async def _get():
        all_voices = await edge_tts.list_voices()
        return [v for v in all_voices if v['Locale'].startswith('th-')]
    voices = asyncio.run(_get())
    return jsonify({ 'voices': voices, 'count': len(voices) })

# ── TTS endpoint ───────────────────────────────────────
@app.route('/tts', methods=['POST'])
def tts():
    """
    Request body (JSON):
    {
        "text":   "ข้อความที่ต้องการแปลงเป็นเสียง",
        "voice":  "th-TH-PremwadeeNeural",   (optional)
        "rate":   "+0%",                       (optional)
        "pitch":  "+0Hz",                      (optional)
        "format": "mp3" | "base64"             (optional, default: mp3)
    }

    Response:
    - format=mp3    → ส่งไฟล์ mp3 โดยตรง
    - format=base64 → ส่ง JSON { audio_base64, duration_hint }
    """
    data  = request.get_json(force=True) or {}
    text  = data.get('text', '').strip()
    voice = data.get('voice', DEFAULT_VOICE)
    rate  = data.get('rate',  DEFAULT_RATE)
    pitch = data.get('pitch', DEFAULT_PITCH)
    fmt   = data.get('format', 'mp3')

    if not text:
        return jsonify({ 'error': 'text is required' }), 400

    print(f"[TTS] voice={voice} | len={len(text)} | text={text[:60]}...")

    async def _generate():
        communicate = edge_tts.Communicate(text, voice, rate=rate, pitch=pitch)
        buf = io.BytesIO()
        async for chunk in communicate.stream():
            if chunk['type'] == 'audio':
                buf.write(chunk['data'])
        buf.seek(0)
        return buf

    try:
        buf = asyncio.run(_generate())

        if fmt == 'base64':
            audio_bytes = buf.read()
            b64 = base64.b64encode(audio_bytes).decode('utf-8')
            # คำนวณ duration คร่าวๆ (mp3 ~128kbps)
            duration_hint = round(len(audio_bytes) / 16000, 1)
            return jsonify({
                'ok':           True,
                'audio_base64': b64,
                'size_bytes':   len(audio_bytes),
                'duration_hint': duration_hint,
                'voice':        voice
            })
        else:
            # ส่งเป็นไฟล์ mp3 โดยตรง
            buf.seek(0)
            return send_file(
                buf,
                mimetype='audio/mpeg',
                as_attachment=False,
                download_name='tts.mp3'
            )

    except Exception as e:
        print(f"[TTS] Error: {e}")
        return jsonify({ 'error': str(e) }), 500


# ── Batch TTS (หลาย scene พร้อมกัน) ───────────────────
@app.route('/tts/batch', methods=['POST'])
def tts_batch():
    """
    Request body (JSON):
    {
        "items": [
            { "id": "scene_1", "text": "ข้อความ scene 1", "voice": "th-TH-PremwadeeNeural" },
            { "id": "scene_2", "text": "ข้อความ scene 2" }
        ],
        "voice": "th-TH-PremwadeeNeural",   (default voice)
        "rate":  "+0%"
    }

    Response:
    {
        "results": [
            { "id": "scene_1", "ok": true, "audio_base64": "...", "duration_hint": 3.2 },
            ...
        ]
    }
    """
    data         = request.get_json(force=True) or {}
    items        = data.get('items', [])
    default_voice = data.get('voice', DEFAULT_VOICE)
    default_rate  = data.get('rate',  DEFAULT_RATE)
    default_pitch = data.get('pitch', DEFAULT_PITCH)

    if not items:
        return jsonify({ 'error': 'items is required' }), 400

    async def _batch():
        results = []
        for item in items:
            item_id = item.get('id', 'unknown')
            text    = item.get('text', '').strip()
            voice   = item.get('voice', default_voice)
            rate    = item.get('rate',  default_rate)
            pitch   = item.get('pitch', default_pitch)

            if not text:
                results.append({ 'id': item_id, 'ok': False, 'error': 'empty text' })
                continue

            try:
                communicate = edge_tts.Communicate(text, voice, rate=rate, pitch=pitch)
                buf = io.BytesIO()
                async for chunk in communicate.stream():
                    if chunk['type'] == 'audio':
                        buf.write(chunk['data'])
                audio_bytes = buf.getvalue()
                b64 = base64.b64encode(audio_bytes).decode('utf-8')
                duration_hint = round(len(audio_bytes) / 16000, 1)
                print(f"[TTS batch] {item_id}: {len(audio_bytes)} bytes, ~{duration_hint}s")
                results.append({
                    'id':            item_id,
                    'ok':            True,
                    'audio_base64':  b64,
                    'size_bytes':    len(audio_bytes),
                    'duration_hint': duration_hint,
                    'voice':         voice
                })
            except Exception as e:
                print(f"[TTS batch] {item_id} error: {e}")
                results.append({ 'id': item_id, 'ok': False, 'error': str(e) })

        return results

    results = asyncio.run(_batch())
    return jsonify({ 'results': results, 'count': len(results) })


if __name__ == '__main__':
    port = int(os.environ.get('TTS_PORT', 8189))
    print('')
    print('╔══════════════════════════════════════╗')
    print('║   HyperFrames TTS Server             ║')
    print(f'║   http://0.0.0.0:{port}                  ║')
    print('╚══════════════════════════════════════╝')
    print('')
    print(f'Default voice : {DEFAULT_VOICE}')
    print(f'Endpoints     : /health /voices /voices/thai /tts /tts/batch')
    print('')
    app.run(host='0.0.0.0', port=port, debug=False)
