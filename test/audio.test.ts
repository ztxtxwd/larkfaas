import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AudioTranscriber,
  audioFormatFromContentType,
  audioFormatFromFileName,
  detectAudioFormat,
  inferAudioFormat,
} from '../src/utils/audio.js';

function bytes(...values: number[]): Buffer {
  return Buffer.from(values);
}

function oggBuffer(): Buffer {
  return Buffer.concat([Buffer.from('OggS'), Buffer.alloc(24)]);
}

function wavBuffer(): Buffer {
  const buffer = Buffer.alloc(44);
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36, 4);
  buffer.write('WAVE', 8, 'ascii');
  return buffer;
}

test('detects audio formats from magic bytes', () => {
  assert.equal(detectAudioFormat(wavBuffer()), 'wav');
  assert.equal(detectAudioFormat(oggBuffer()), 'ogg');
  assert.equal(detectAudioFormat(Buffer.from('ID3\x04\x00\x00')), 'mp3');
  assert.equal(detectAudioFormat(Buffer.from('fLaC\x00\x00\x00\x22')), 'flac');
  assert.equal(detectAudioFormat(bytes(0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70)), 'm4a');
  assert.equal(detectAudioFormat(bytes(0x1a, 0x45, 0xdf, 0xa3, 0x01)), 'webm');
  assert.equal(detectAudioFormat(Buffer.from('#!AMR\n')), 'amr');
  assert.equal(detectAudioFormat(bytes(0xff, 0xfb, 0x90, 0x64)), 'mp3');
  assert.equal(detectAudioFormat(bytes(0xff, 0xf1, 0x50, 0x80)), 'aac');
  assert.equal(detectAudioFormat(Buffer.from('not audio')), undefined);
});

test('infers format from content type and filename fallback', () => {
  assert.equal(audioFormatFromContentType('audio/ogg; codecs=opus'), 'ogg');
  assert.equal(audioFormatFromContentType('application/octet-stream'), undefined);
  assert.equal(audioFormatFromFileName('voice.opus'), 'ogg');
  assert.equal(audioFormatFromFileName('VOICE.WAV'), 'wav');
  assert.equal(
    inferAudioFormat({ buffer: Buffer.from('unknown'), contentType: 'audio/mpeg' }),
    'mp3',
  );
  assert.equal(inferAudioFormat({ buffer: Buffer.from('unknown'), fileName: 'a.m4a' }), 'm4a');
  // magic bytes 优先于 content-type。
  assert.equal(
    inferAudioFormat({ buffer: oggBuffer(), contentType: 'audio/mpeg' }),
    'ogg',
  );
});

test('transcriber is disabled without an api key', async () => {
  const transcriber = new AudioTranscriber({
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'qwen/qwen3-asr-0.6b',
  });
  assert.equal(transcriber.enabled, false);
  await assert.rejects(() => transcriber.transcribe(oggBuffer()), /STT_API_KEY/);
});

test('transcriber posts base64 audio to the OpenRouter-compatible endpoint', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response(
      JSON.stringify({
        text: '你好，这是一条语音。',
        usage: { seconds: 2.5, cost: 0.00001, total_tokens: 12 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;

  const transcriber = new AudioTranscriber({
    apiKey: 'fake-key',
    baseUrl: 'https://openrouter.ai/api/v1/',
    model: 'qwen/qwen3-asr-0.6b',
    language: 'zh',
    fetchImpl,
  });
  const audio = oggBuffer();
  const result = await transcriber.transcribe(audio, { contentType: 'application/octet-stream' });

  assert.equal(result.text, '你好，这是一条语音。');
  assert.equal(result.format, 'ogg');
  assert.equal(result.seconds, 2.5);
  assert.equal(result.cost, 0.00001);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, 'https://openrouter.ai/api/v1/audio/transcriptions');
  const headers = calls[0]?.init.headers as Record<string, string>;
  assert.equal(headers.Authorization, 'Bearer fake-key');
  const body = JSON.parse(String(calls[0]?.init.body)) as {
    model: string;
    input_audio: { data: string; format: string };
    language?: string;
  };
  assert.equal(body.model, 'qwen/qwen3-asr-0.6b');
  assert.equal(body.language, 'zh');
  assert.equal(body.input_audio.format, 'ogg');
  assert.equal(body.input_audio.data, audio.toString('base64'));
});

test('accepts a full transcription URL without appending the path twice', async () => {
  let calledUrl = '';
  const fetchImpl = (async (input: string | URL | Request) => {
    calledUrl = String(input);
    return new Response(JSON.stringify({ text: 'ok' }), { status: 200 });
  }) as typeof fetch;
  const transcriber = new AudioTranscriber({
    apiKey: 'k',
    baseUrl: 'https://example.com/v1/audio/transcriptions',
    model: 'm',
    fetchImpl,
  });
  await transcriber.transcribe(oggBuffer());
  assert.equal(calledUrl, 'https://example.com/v1/audio/transcriptions');
});

test('surfaces provider errors and malformed responses', async () => {
  const failing = new AudioTranscriber({
    apiKey: 'k',
    baseUrl: 'https://example.com/v1',
    model: 'm',
    fetchImpl: (async () =>
      new Response(JSON.stringify({ error: { message: 'invalid api key' } }), {
        status: 401,
      })) as typeof fetch,
  });
  await assert.rejects(
    () => failing.transcribe(oggBuffer()),
    /HTTP 401.*invalid api key/,
  );

  const malformed = new AudioTranscriber({
    apiKey: 'k',
    baseUrl: 'https://example.com/v1',
    model: 'm',
    fetchImpl: (async () =>
      new Response(JSON.stringify({ nope: true }), { status: 200 })) as typeof fetch,
  });
  await assert.rejects(() => malformed.transcribe(oggBuffer()), /缺少 text/);

  const unknownFormat = new AudioTranscriber({
    apiKey: 'k',
    baseUrl: 'https://example.com/v1',
    model: 'm',
    fetchImpl: (async () => new Response('{}', { status: 200 })) as typeof fetch,
  });
  await assert.rejects(
    () => unknownFormat.transcribe(Buffer.from('mystery bytes')),
    /无法识别音频格式/,
  );
});

test('explicit format overrides detection', async () => {
  let body: Record<string, unknown> = {};
  const transcriber = new AudioTranscriber({
    apiKey: 'k',
    baseUrl: 'https://example.com/v1',
    model: 'm',
    fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
      body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({ text: 'ok' }), { status: 200 });
    }) as typeof fetch,
  });
  await transcriber.transcribe(Buffer.from('anything'), { format: 'wav' });
  assert.deepEqual((body.input_audio as { format: string }).format, 'wav');
});
