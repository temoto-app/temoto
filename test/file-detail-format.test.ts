import { describe, expect, it } from 'vitest'
import type { FileDescribeResult } from '../src/shared/file-detail.js'
import { translate } from '../src/renderer/src/i18n/index.js'
import {
  buildDetailView,
  codecName,
  formatBitrate,
  formatDuration,
  formatFps,
  formatResolution,
  formatSampleRate
} from '../src/renderer/src/file-detail-format.js'

type Ok = Extract<FileDescribeResult, { status: 'ok' }>
const base: Ok = { status: 'ok', sizeBytes: 2048, mtimeMs: Date.UTC(2026, 11, 8, 3, 4, 5), birthtimeMs: null, detail: null }
const en = (key: string, params?: Record<string, string | number>): string => translate('en', key, params)
const ja = (key: string, params?: Record<string, string | number>): string => translate('ja', key, params)
const rowsOf = (result: Ok, lang: 'en' | 'ja'): Record<string, string> =>
  Object.fromEntries(buildDetailView(result, lang === 'en' ? (en as never) : (ja as never), lang).rows.map((r) => [r.label, r.value]))

describe('file detail formatting: numbers', () => {
  it('formats sample rates, fps, resolutions, bit rates and durations', () => {
    expect(formatSampleRate(44100)).toBe('44.1 kHz')
    expect(formatSampleRate(48000)).toBe('48 kHz')
    expect(formatSampleRate(22050)).toBe('22.05 kHz')
    expect(formatSampleRate(8000)).toBe('8 kHz')
    expect(formatSampleRate(500)).toBe('500 Hz')
    expect(formatFps(29.97)).toBe('29.97 fps')
    expect(formatFps(30)).toBe('30 fps')
    expect(formatFps(23.976)).toBe('23.976 fps')
    expect(formatResolution(1920, 1080)).toBe('1920 × 1080')
    expect(formatBitrate(1411200)).toBe('1.4 Mbps')
    expect(formatBitrate(320000)).toBe('320 kbps')
    expect(formatBitrate(5_200_000)).toBe('5.2 Mbps')
    expect(formatBitrate(100)).toBe('1 kbps')
    expect(formatDuration(1500)).toBe('0:01.5')
    expect(formatDuration(65_000)).toBe('1:05')
    expect(formatDuration(3_725_000)).toBe('1:02:05')
    expect(formatDuration(600_000)).toBe('10:00')
  })

  it('names known codecs, shows unknown ones as they are, and hides the ones that say nothing', () => {
    expect(codecName('h264')).toBe('H.264')
    expect(codecName('hevc')).toBe('H.265 (HEVC)')
    expect(codecName('XYZ1')).toBe('XYZ1')
    expect(codecName('unknown')).toBeNull()
    expect(codecName('mp4a')).toBeNull()
  })
})

describe('file detail formatting: rows', () => {
  it('always has size and modified; created only when main knows it; exact bytes from 1 KB up', () => {
    const r = rowsOf(base, 'en')
    expect(r['Size']).toBe('2.0 KB (2,048 bytes)')
    expect(r['Modified']).toBeDefined()
    expect(r['Created']).toBeUndefined()
    expect(rowsOf({ ...base, sizeBytes: 12, birthtimeMs: 1 }, 'en')).toMatchObject({ Size: '12 B' })
    expect(rowsOf({ ...base, birthtimeMs: 1 }, 'en')['Created']).toBeDefined()
  })

  it('shows a wav the way the owner asked: sample rate, channels, bit depth, length', () => {
    const wav = { ...base, detail: { kind: 'wav' as const, audio: { codec: 'pcm', sampleRate: 44100, channels: 2, bitDepth: 16, durationMs: 90_000, bitrate: 1411200 } } }
    expect(rowsOf(wav, 'en')).toMatchObject({ Codec: 'PCM', 'Sample rate': '44.1 kHz', Channels: 'Stereo', 'Bit depth': '16-bit', Length: '1:30', 'Bit rate': '1.4 Mbps' })
    expect(rowsOf(wav, 'ja')).toMatchObject({ コーデック: 'PCM', サンプルレート: '44.1 kHz', チャンネル: 'ステレオ', ビット深度: '16 ビット', 長さ: '1:30' })
    expect(buildDetailView(wav, en as never, 'en').kind).toBe('WAV audio')
    expect(buildDetailView(wav, ja as never, 'ja').kind).toBe('WAV 音声')
  })

  it('shows a video: resolution, codec, fps, rotation, length, audio', () => {
    const mp4 = {
      ...base,
      detail: { kind: 'mp4' as const, video: { codec: 'h264', width: 1920, height: 1080, fps: 29.97, rotation: 90, durationMs: 10_000, audioTracks: 2, audio: { codec: 'aac', sampleRate: 48000, channels: 2 } } }
    }
    expect(rowsOf(mp4, 'en')).toMatchObject({
      Dimensions: '1920 × 1080',
      Codec: 'H.264',
      'Frame rate': '29.97 fps',
      Rotation: '90° clockwise',
      Length: '0:10',
      Audio: 'AAC · 48 kHz · Stereo (+1 more)'
    })
    expect(rowsOf(mp4, 'ja')).toMatchObject({ 解像度: '1920 × 1080', フレームレート: '29.97 fps', 回転: '時計回りに 90°' })
    const silent = { ...base, detail: { kind: 'avi' as const, video: { codec: 'mpeg4', width: 2, height: 2, audioTracks: 0 } } }
    expect(rowsOf(silent, 'en')['Audio']).toBe('No audio track')
  })

  it('shows an image, and leaves out what main did not read', () => {
    const png = { ...base, detail: { kind: 'png' as const, image: { width: 1920, height: 1080, bitDepth: 8, colorModel: 'rgba' as const } } }
    expect(rowsOf(png, 'en')).toMatchObject({ Dimensions: '1920 × 1080', Color: '8-bit · RGBA' })
    const rotated = { ...base, detail: { kind: 'jpeg' as const, image: { width: 4, height: 3, orientation: 6 } } }
    expect(rowsOf(rotated, 'en')).toMatchObject({ Orientation: 'Rotate 90° clockwise' })
    expect(rowsOf(rotated, 'en')['Color']).toBeUndefined()
    const bare = { ...base, detail: { kind: 'mp3' as const, audio: { codec: 'mp3', sampleRate: 44100, channels: 1 } } }
    const r = rowsOf(bare, 'en')
    expect(r['Length']).toBeUndefined()
    expect(r['Bit rate']).toBeUndefined()
    expect(r['Channels']).toBe('Mono')
  })

  it('with no detail (broken or unsupported) shows only size and dates, and no kind line', () => {
    const v = buildDetailView(base, en as never, 'en')
    expect(v.kind).toBeNull()
    expect(v.rows.map((r) => r.label)).toEqual(['Size', 'Modified'])
  })
})
