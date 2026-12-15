// What ffmpeg may open when it reads an upload: the options both
// transcribers put in front of `-i`.
//
// They are ffmpeg's own allowlists. `-format_whitelist` names the demuxers it
// may use; `-codec_whitelist` names the decoders it may open, while probing as
// well as while decoding (finding a stream's parameters already decodes
// frames). A full ffmpeg build carries hundreds of decoders that a voice note
// never needs, and a crafted file can name any of them from inside an MP4 or
// MKV: CVE-2026-8461, a heap overflow in the MagicYUV video decoder, was one.
// These lists keep such a decoder from ever being opened, whichever ffmpeg the
// host has.
//
// Every run here reads sound only (`-vn`), from a voice note or from a video's
// sound track, so the codec list has no video decoders at all. A picture track
// in the file is then reported ("Codec (h264) not on whitelist") and skipped,
// and the run goes on with the sound. A file in a container off the list fails
// with "Format not on whitelist"; sound in a codec off the list fails like a
// video with no sound track, and is recorded the same way.
//
// Names are ffmpeg's demuxer and decoder names (`ffmpeg -formats`,
// `ffmpeg -decoders`). A name the build lacks is ignored.

// MP4, MOV, M4A, 3GP (mov); MKV, WebM (matroska); MPEG program streams
// (mpeg); then the plain sound files browsers and phones record.
export const AUDIO_FORMATS = Object.freeze([
  'mov', 'matroska', 'mpeg', 'ogg', 'wav', 'mp3', 'flac', 'aac', 'caf', 'amr', 'aiff',
])

export const AUDIO_CODECS = Object.freeze([
  'aac', 'aac_fixed', 'aac_latm', 'mp3', 'mp3float', 'mp2', 'mp2float',
  'opus', 'libopus', 'vorbis', 'libvorbis', 'flac', 'alac', 'ac3', 'ac3_fixed',
  'eac3', 'amrnb', 'amrwb', 'libopencore_amrnb', 'libopencore_amrwb', 'gsm',
  'gsm_ms', 'adpcm_ima_qt', 'adpcm_ima_wav', 'adpcm_ms', 'pcm_s8', 'pcm_u8',
  'pcm_s16le', 'pcm_s16be', 'pcm_s24le', 'pcm_s24be', 'pcm_s32le', 'pcm_s32be',
  'pcm_f32le', 'pcm_f32be', 'pcm_f64le', 'pcm_f64be', 'pcm_mulaw', 'pcm_alaw',
  'pcm_bluray', 'pcm_dvd',
])

// Put these right before `-i <upload>`.
export const AUDIO_INPUT_OPTIONS = Object.freeze([
  '-format_whitelist', AUDIO_FORMATS.join(','),
  '-codec_whitelist', AUDIO_CODECS.join(','),
])
