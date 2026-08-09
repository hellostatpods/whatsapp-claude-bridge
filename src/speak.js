import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { config } from './config.js'

const run = promisify(execFile)

/** A voice note nobody wants to sit through past a minute or two of speech. */
const MAX_CHARS = 1500

/** Whether ElevenLabs is configured for spoken replies. Checked once at startup. */
export const speechAvailable = Boolean(config.elevenlabsApiKey && config.elevenlabsVoiceId)

/**
 * Synthesize text to speech via ElevenLabs and return the path to an
 * Opus/Ogg file (a temporary directory owned by the caller — clean it up
 * once the file has been sent).
 *
 * One voice (ELEVENLABS_VOICE_ID) covers every language its multilingual
 * model supports: it detects the language from the text itself, unlike the
 * macOS `say` voices this replaced, which are strictly one language each and
 * ship thin non-English coverage.
 *
 * Never throws: a reply that can't be spoken should still have gone out as
 * text already, so failing quietly here just means no voice note follows.
 */
export async function speak(text) {
  if (!speechAvailable) return null

  const trimmed = text.replace(/\s+/g, ' ').trim().slice(0, MAX_CHARS)
  if (!trimmed) return null

  const dir = mkdtempSync(join(tmpdir(), 'wa-bridge-tts-'))
  const mp3Path = join(dir, 'speech.mp3')
  const oggPath = join(dir, 'speech.ogg')

  try {
    const res = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${config.elevenlabsVoiceId}`, {
      method: 'POST',
      headers: {
        'xi-api-key': config.elevenlabsApiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text: trimmed, model_id: config.elevenlabsModel }),
    })

    if (!res.ok) {
      console.error('   ✗ ElevenLabs TTS failed:', res.status, await res.text())
      return null
    }

    writeFileSync(mp3Path, Buffer.from(await res.arrayBuffer()))
    await run(config.ffmpegBin, ['-y', '-i', mp3Path, '-c:a', 'libopus', '-b:a', '24k', oggPath])
    return oggPath
  } catch (err) {
    console.error('   ✗ speech synthesis failed:', err?.message ?? err)
    return null
  }
}
