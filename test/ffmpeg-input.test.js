import './support/temp-root.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { AUDIO_FORMATS, AUDIO_CODECS, AUDIO_INPUT_OPTIONS } from '../src/ffmpeg-input.js'
import { makeAzureTranscriber } from '../src/cloud-transcribe.js'
import { makeTranscriber } from '../src/transcribe.js'

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src')

// The options in front of `-i` in one recorded ffmpeg run.
function inputOptions(args) {
  const i = args.indexOf('-i')
  return args.slice(i - AUDIO_INPUT_OPTIONS.length, i)
}

test('the options are ffmpeg allowlists of exact names, with no video decoder', () => {
  assert.deepEqual(AUDIO_INPUT_OPTIONS.filter((_, i) => i % 2 === 0), ['-format_whitelist', '-codec_whitelist'])
  for (const list of [AUDIO_INPUT_OPTIONS[1], AUDIO_INPUT_OPTIONS[3]]) {
    assert.match(list, /^[a-z0-9_]+(,[a-z0-9_]+)*$/)
  }
  for (const video of ['h264', 'hevc', 'magicyuv', 'mjpeg', 'png']) assert.ok(!AUDIO_CODECS.includes(video), video)
  for (const kept of ['mov', 'matroska', 'ogg']) assert.ok(AUDIO_FORMATS.includes(kept), kept)
  for (const kept of ['aac', 'opus', 'mp3']) assert.ok(AUDIO_CODECS.includes(kept), kept)
})

test('the cloud transcriber passes the allowlist right before the upload', async () => {
  const calls = []
  const t = makeAzureTranscriber({
    key: 'k',
    exec: async (cmd, args) => { calls.push([cmd, args]); fs.writeFileSync(args[args.length - 1], 'flac'); return { stdout: '' } },
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ combinedPhrases: [{ text: 'hi' }] }) }),
  })
  await t.transcribeFile('/media/ab/abc')
  assert.equal(calls[0][0], 'ffmpeg')
  assert.deepEqual(inputOptions(calls[0][1]), [...AUDIO_INPUT_OPTIONS])
  assert.equal(calls[0][1][calls[0][1].indexOf('-i') + 1], '/media/ab/abc')
})

test('the whisper transcriber passes the allowlist right before the upload', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matron-ffin-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const modelPath = path.join(dir, 'ggml-small.bin'); fs.writeFileSync(modelPath, '')
  const cliPath = path.join(dir, 'whisper-cli'); fs.writeFileSync(cliPath, '')
  const calls = []
  const tr = makeTranscriber({ modelPath, cliPath, prompt: '', log: { log() {}, error() {} }, exec: async (cmd, args) => {
    calls.push([cmd, args])
    if (cmd === 'ffmpeg') { fs.writeFileSync(args[args.length - 1], Buffer.alloc(64)); return { stdout: '' } }
    return { stdout: 'hello there' }
  } })
  await tr.transcribeFile('/media/ab/abc')
  const ffmpeg = calls.find(([cmd]) => cmd === 'ffmpeg')
  assert.deepEqual(inputOptions(ffmpeg[1]), [...AUDIO_INPUT_OPTIONS])
})

// A new ffmpeg spawn under src/ has to carry the allowlist too.
test('every ffmpeg spawn under src/ carries AUDIO_INPUT_OPTIONS', () => {
  const missing = []
  let spawns = 0
  for (const name of fs.readdirSync(SRC, { recursive: true })) {
    if (!String(name).endsWith('.js')) continue
    const code = fs.readFileSync(path.join(SRC, String(name)), 'utf8')
    for (const m of code.matchAll(/\(\s*['"](ffmpeg|ffprobe)['"]\s*,([^)]*)/g)) {
      spawns++
      if (!m[2].includes('...AUDIO_INPUT_OPTIONS')) missing.push(`${name}: ${m[0].slice(0, 120)}`)
    }
  }
  assert.ok(spawns >= 2, 'the scan found no ffmpeg spawn: the pattern no longer matches the code')
  assert.deepEqual(missing, [])
})

// With a real ffmpeg, when the host has one: what the allowlist refuses and
// what it lets through, via the cloud transcriber's real conversion.
function ffmpegCan(encoder) {
  try {
    const out = execFileSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    return new RegExp(`^\\s\\S{6}\\s+${encoder}\\s`, 'm').test(out)
  } catch { return false }
}

function realCase(name, encoders, ffmpegArgs, expectRefused) {
  test(`with a real ffmpeg: ${name}`, { skip: encoders.every(ffmpegCan) ? false : `this host's ffmpeg cannot write ${encoders.join(', ')}` }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matron-ffin-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    // Extensionless, like a stored blob: ffmpeg has to sniff the container.
    const upload = path.join(dir, 'blob')
    try {
      execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...ffmpegArgs, upload], { stdio: 'ignore' })
    } catch {
      // A build without lavfi (one cut down to what voice notes need) cannot
      // make the test file.
      t.skip("this host's ffmpeg cannot make the test file")
      return
    }
    let fetched = 0
    const tr = makeAzureTranscriber({
      key: 'k',
      fetchImpl: async () => { fetched++; return { ok: true, status: 200, json: async () => ({ combinedPhrases: [{ text: 'hello' }] }) } },
    })
    if (expectRefused) {
      await assert.rejects(tr.transcribeFile(upload), (err) => err.decodeFailed === true && expectRefused.test(String(err.stderr || err.message)))
      assert.equal(fetched, 0)
    } else {
      assert.equal(await tr.transcribeFile(upload), 'hello')
    }
  })
}

const tone = ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1']
const picture = ['-f', 'lavfi', '-i', 'testsrc=size=64x48:rate=10:duration=1']

realCase('an M4A voice note goes through', ['aac'], [...tone, '-c:a', 'aac', '-f', 'mp4'], null)
realCase('an Opus WebM voice note goes through', ['libopus'], [...tone, '-c:a', 'libopus', '-f', 'webm'], null)
realCase('a phone video\'s sound goes through, its picture track skipped', ['libx264', 'aac'],
  [...picture, ...tone, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-f', 'mp4'], null)
realCase('a video whose picture is MagicYUV still gives its sound, never decoding the picture', ['magicyuv', 'aac'],
  [...picture, ...tone, '-c:v', 'magicyuv', '-c:a', 'aac', '-f', 'mov'], null)
realCase('sound in a codec off the list (DTS) is refused', ['dca'],
  ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1', '-c:a', 'dca', '-strict', '-2', '-f', 'matroska'], /not on whitelist|Error while opening decoder|does not contain any stream/)
realCase('a container off the list is refused', ['pcm_s16be'], [...tone, '-f', 'au'], /Format not on whitelist/)
