import { readFileSync } from 'node:fs'
import { config } from './config.js'

const ENDPOINT = 'https://api.groq.com/openai/v1/audio/transcriptions'

/** Whether a Groq API key is configured. Checked once at startup. */
export const transcriptionAvailable = Boolean(config.groqApiKey)

/**
 * Transcribe a voice note via Groq's hosted Whisper API.
 *
 * Runs on Groq's own accelerators rather than locally: large-v3-turbo on
 * ordinary CPU runs slower than realtime, which would turn a real voice note
 * into a multi-minute wait. Groq also accepts WhatsApp's Opus-in-Ogg voice
 * notes as-is, so — unlike the local whisper.cpp path this replaced — no
 * ffmpeg conversion is needed before upload.
 *
 * Never throws: a voice note that fails to transcribe should still reach
 * Claude as a plain attachment, not take the whole turn down with it.
 *
 * @returns {Promise<string|null>}
 */
export async function transcribe(audioPath) {
  if (!transcriptionAvailable) return null

  try {
    const form = new FormData()
    form.append('file', new Blob([readFileSync(audioPath)]), 'audio.ogg')
    form.append('model', config.groqWhisperModel)

    const res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.groqApiKey}` },
      body: form,
    })

    if (!res.ok) {
      console.error('   ✗ Groq transcription failed:', res.status, await res.text())
      return null
    }

    const data = await res.json()
    return data.text?.trim() || null
  } catch (err) {
    console.error('   ✗ transcription failed:', err?.message ?? err)
    return null
  }
}
