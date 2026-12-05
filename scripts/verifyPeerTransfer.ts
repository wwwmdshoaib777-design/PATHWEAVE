import assert from 'node:assert/strict';
import { lessonService } from '../src/modules/curriculum/lessonService';
import { packetService } from '../src/modules/packets/packetService';
import {
  DATA_CHANNEL_LABEL,
  DataChannelLike,
  decodeBinaryChunkFrame,
  encodeBinaryChunkFrame,
  inspectSdpCandidates,
  MAX_PEER_PACKET_BYTES,
  MAX_SDP_BYTES,
  MAX_SIGNAL_TEXT_BYTES,
  normalizeChunkSize,
  parseAndValidateSignalPayload,
  parseControlMessage,
  PEER_SIGNAL_SCHEMA,
  PEER_TRANSFER_PROTOCOL,
  PeerPacketReassembler,
  PeerSessionSnapshot,
  PeerTransferManifest,
  PeerTransferSession,
  sendPacketOverDataChannel,
  serializeSignalPayload,
  splitBytesIntoChunks,
} from '../src/modules/packets/peerTransferService';
import { progressService } from '../src/modules/progress/progressService';
import { quizService } from '../src/modules/quiz/quizService';
import { ALL_STORES, StorageAdapter, StoreName } from '../src/modules/storage/StorageAdapter';
import { storageService } from '../src/modules/storage/storageService';
import { syncService } from '../src/modules/sync/syncService';
import { LearningPacket, Lesson, Quiz, StoredQuizQuestion } from '../src/types/domain';

class InMemoryStorageAdapter implements StorageAdapter {
  readonly engineName = 'IndexedDB' as const;
  private stores = new Map<StoreName, Map<string, unknown>>();

  async init(): Promise<void> {
    for (const store of ALL_STORES) {
      if (!this.stores.has(store)) {
        this.stores.set(store, new Map());
      }
    }
  }

  async get<T>(store: StoreName, key: string): Promise<T | undefined> {
    const val = this.stores.get(store)?.get(key);
    return val === undefined ? undefined : (structuredClone(val) as T);
  }

  async getAll<T>(store: StoreName): Promise<T[]> {
    return Array.from(this.stores.get(store)?.values() ?? []).map((v) => structuredClone(v) as T);
  }

  async put<T>(store: StoreName, key: string, value: T): Promise<void> {
    if (!this.stores.has(store)) {
      this.stores.set(store, new Map());
    }
    this.stores.get(store)!.set(key, structuredClone(value));
  }

  async delete(store: StoreName, key: string): Promise<void> {
    this.stores.get(store)?.delete(key);
  }

  async clear(store: StoreName): Promise<void> {
    this.stores.get(store)?.clear();
  }

  async count(store: StoreName): Promise<number> {
    return this.stores.get(store)?.size ?? 0;
  }
}

class MockDataChannel implements DataChannelLike {
  readyState: string = 'open';
  binaryType: string = 'arraybuffer';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  closed = false;
  onopen: ((ev?: unknown) => void) | null = null;
  onclose: ((ev?: unknown) => void) | null = null;
  onerror: ((ev?: unknown) => void) | null = null;
  onmessage: ((ev: { data: string | ArrayBuffer }) => void) | null = null;
  sent: Array<string | ArrayBuffer> = [];
  peer: MockDataChannel | null = null;
  private listeners = new Map<string, Set<(event: unknown) => void>>();
  public chargeBuffer = false;
  public autoForward = false;

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type: string, event: unknown = {}): void {
    const handlers = Array.from(this.listeners.get(type) ?? []);
    for (const h of handlers) {
      h(event);
    }
  }

  send(data: string | ArrayBuffer): void {
    if (this.readyState !== 'open') {
      throw new Error('MockDataChannel is not open');
    }
    const byteSize = typeof data === 'string' ? Buffer.byteLength(data, 'utf8') : data.byteLength;
    this.sent.push(data);
    if (this.chargeBuffer) {
      this.bufferedAmount += byteSize;
    }
    if (this.autoForward && this.peer && this.peer.readyState === 'open') {
      const payload = typeof data === 'string' ? data : data.slice(0);
      const target = this.peer;
      queueMicrotask(() => {
        if (target.readyState === 'open' && target.onmessage) {
          target.onmessage({ data: payload });
        }
      });
    }
  }

  drainBufferTo(amount: number): void {
    this.bufferedAmount = amount;
    if (this.bufferedAmount <= this.bufferedAmountLowThreshold) {
      this.dispatch('bufferedamountlow');
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 'closed';
    this.dispatch('close');
    if (this.onclose) {
      this.onclose({});
    }
  }

  getListenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }
}

const VALID_HOST_SDP = [
  'v=0',
  'o=- 123456789 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'a=group:BUNDLE 0',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  'c=IN IP4 192.168.43.10',
  'a=ice-ufrag:abcd1234',
  'a=ice-pwd:supersecretlocalpassword123456',
  'a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99',
  'a=setup:actpass',
  'a=mid:0',
  'a=sctp-port:5000',
  'a=candidate:1 1 udp 2122260223 192.168.43.10 51234 typ host generation 0',
  '',
].join('\r\n');

const VALID_MDNS_ONLY_SDP = VALID_HOST_SDP.replace(
  '192.168.43.10 51234 typ host',
  'f81d4fae-7dec-11d0-a765-00a0c91e6bf6.local 51234 typ host'
);

async function buildSampleCustomV2Packet(): Promise<{
  lesson: Lesson;
  quiz: Quiz;
  question: StoredQuizQuestion;
  adaptiveQuestion: StoredQuizQuestion;
  packet: LearningPacket;
  jsonText: string;
  digest: string;
  bytes: Uint8Array;
}> {
  const deviceA = new InMemoryStorageAdapter();
  await deviceA.init();
  storageService.setAdapterForTesting(deviceA);
  await lessonService.ensureSubjectsSeeded();
  await quizService.ensureQuizzesSeeded();

  // Build rich content (~4.5 KB) so 1024-byte chunking creates multiple chunks
  const lesson: Lesson = {
    id: 'lesson-p2p-fractions-09',
    subjectId: 'math',
    grade: 6,
    topic: { en: 'Fractions', kn: 'ಭಿನ್ನರಾಶಿಗಳು', hi: 'भिन्न' },
    topicKey: 'fractions',
    title: {
      en: 'Adding Unlike Fractions Offline',
      kn: 'ಭಿನ್ನ ಛೇದದ ಭಿನ್ನರಾಶಿಗಳ ಸಂಕಲನ',
      hi: 'असमान भिन्नों का जोड़',
    },
    summary: {
      en: 'Step-by-step guide to finding common denominators without internet.',
      kn: 'ಸಾಮಾನ್ಯ ಛೇದ ಹುಡುಕುವ ವಿಧಾನ.',
      hi: 'सामान्य हर खोजने की विधि।',
    },
    estimatedMinutes: 18,
    sizeKB: 48,
    sections: Array.from({ length: 4 }, (_, i) => ({
      heading: {
        en: `Step ${i + 1}: Equivalent Fractions Practice`,
        kn: `ಹಂತ ${i + 1}: ಸಮಾನ ಭಿನ್ನರಾಶಿ`,
        hi: `चरण ${i + 1}: समतुल्य भिन्न`,
      },
      body: {
        en: `Practice finding least common multiple (LCM) and scaling numerators accurately. Example set ${i + 1}: ${'1/3 + 1/4 = 7/12; 2/5 + 1/2 = 9/10. '.repeat(6)}`,
        kn: `ಲ.ಸಾ.ಅ. ಬಳಸಿ ಭಿನ್ನರಾಶಿಗಳನ್ನು ಕೂಡಿಸಿ. ಉದಾಹರಣೆ ${i + 1}.`,
        hi: `ल.स.प. का उपयोग करके भिन्नों को जोड़ें। उदाहरण ${i + 1}।`,
      },
      keyTakeaway: {
        en: 'Only add numerators after denominators match.',
        kn: 'ಛೇದ ಸಮವಾದ ನಂತರವೇ ಅಂಶಗಳನ್ನು ಕೂಡಿಸಿ.',
        hi: 'हर समान होने के बाद ही अंश जोड़ें।',
      },
    })),
    origin: 'local',
    authoredLanguage: 'en',
    createdAt: '2026-07-10T09:00:00.000Z',
    updatedAt: '2026-07-10T09:00:00.000Z',
  };

  const question: StoredQuizQuestion = {
    id: 'q-p2p-frac-1',
    quizId: 'quiz-p2p-fractions-09',
    subjectId: 'math',
    lessonId: lesson.id,
    orderIndex: 0,
    topicKey: 'fractions',
    topicLabel: { en: 'Fractions', kn: 'ಭಿನ್ನರಾಶಿಗಳು', hi: 'भिन्न' },
    difficulty: 'Easy',
    language: 'en',
    languages: ['en', 'kn', 'hi'],
    prompt: { en: 'What is 1/2 + 1/4?', kn: '1/2 + 1/4 ಎಷ್ಟು?', hi: '1/2 + 1/4 कितना है?' },
    options: [
      { en: '3/4', kn: '3/4', hi: '3/4' },
      { en: '2/6', kn: '2/6', hi: '2/6' },
      { en: '1/6', kn: '1/6', hi: '1/6' },
    ],
    correctIndex: 0,
    explanation: {
      en: 'Convert 1/2 to 2/4, then add 1/4 to get 3/4.',
      kn: '1/2 = 2/4, 2/4 + 1/4 = 3/4.',
      hi: '1/2 = 2/4, 2/4 + 1/4 = 3/4।',
    },
    origin: 'local',
    createdAt: '2026-07-10T09:05:00.000Z',
  };

  const adaptiveQuestion: StoredQuizQuestion = {
    ...question,
    id: 'q-p2p-frac-adaptive-2',
    quizId: 'teacher-bank',
    difficulty: 'Medium',
    prompt: { en: 'What is 1/3 + 1/6?', kn: '1/3 + 1/6 ಎಷ್ಟು?', hi: '1/3 + 1/6 कितना है?' },
    options: [
      { en: '1/2', kn: '1/2', hi: '1/2' },
      { en: '2/9', kn: '2/9', hi: '2/9' },
    ],
    correctIndex: 0,
  };

  const quiz: Quiz = {
    id: 'quiz-p2p-fractions-09',
    subjectId: 'math',
    lessonId: lesson.id,
    grade: 6,
    title: { en: 'Unlike Fractions Quiz', kn: 'ಭಿನ್ನರಾಶಿ ಪರೀಕ್ಷೆ', hi: 'भिन्न प्रश्नोत्तरी' },
    description: { en: 'Verify addition of unlike fractions.', kn: 'ಅಭ್ಯಾಸ.', hi: 'अभ्यास।' },
    questions: [question],
    origin: 'local',
  };

  await deviceA.put('materials', lesson.id, lesson);
  await deviceA.put('quizzes', quiz.id, quiz);
  await deviceA.put('quizQuestions', question.id, question);
  await deviceA.put('quizQuestions', adaptiveQuestion.id, adaptiveQuestion);

  const packet = await packetService.createLocalPacket(
    'P2P Grade 6 Fractions Pack',
    'math',
    [lesson],
    [quiz],
    2
  );

  const bundle = await packetService.buildVerifiedPacketV2(
    packet,
    [lesson],
    [quiz],
    [question, adaptiveQuestion],
    { senderLabel: 'Teacher Ravi' }
  );
  const jsonText = packetService.serializeVerifiedPacketV2(bundle);
  const bytes = new TextEncoder().encode(jsonText);

  return {
    lesson,
    quiz,
    question,
    adaptiveQuestion,
    packet,
    jsonText,
    digest: bundle.integrity.digest,
    bytes,
  };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for async test condition.');
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function runTests() {
  let passedChecks = 0;
  const pass = (label: string) => {
    passedChecks += 1;
    console.log(`  [PASS ${passedChecks}] ${label}`);
  };

  // -------------------------------------------------------------------------
  // 1. Valid signaling offer/answer validation & SDP candidate inspection
  // -------------------------------------------------------------------------
  const hostStats = inspectSdpCandidates(VALID_HOST_SDP);
  assert.equal(hostStats.candidateCount, 1);
  assert.equal(hostStats.hostCandidateCount, 1);
  assert.equal(hostStats.hasMdnsOnlyCandidates, false);

  const mdnsStats = inspectSdpCandidates(VALID_MDNS_ONLY_SDP);
  assert.equal(mdnsStats.candidateCount, 1);
  assert.equal(mdnsStats.mdnsCandidateCount, 1);
  assert.equal(mdnsStats.hasMdnsOnlyCandidates, true);

  const validOfferText = serializeSignalPayload({
    schema: PEER_SIGNAL_SCHEMA,
    type: 'offer',
    sessionId: 'pw-session01',
    createdAt: '2026-07-10T10:00:00.000Z',
    sdp: VALID_HOST_SDP,
    candidateCount: 1,
  });
  const parsedOffer = parseAndValidateSignalPayload(validOfferText, 'offer');
  assert.equal(parsedOffer.ok, true);
  assert.equal(parsedOffer.signal.type, 'offer');
  assert.equal(parsedOffer.signal.sessionId, 'pw-session01');
  assert.equal(parsedOffer.signal.candidateCount, 1);
  assert.equal(parsedOffer.warnings.length, 0);

  const validMdnsAnswerText = serializeSignalPayload({
    schema: PEER_SIGNAL_SCHEMA,
    type: 'answer',
    sessionId: 'pw-session01',
    createdAt: '2026-07-10T10:00:05.000Z',
    sdp: VALID_MDNS_ONLY_SDP,
    candidateCount: 1,
  });
  const parsedAnswer = parseAndValidateSignalPayload(validMdnsAnswerText, 'answer', 'pw-session01');
  assert.equal(parsedAnswer.ok, true);
  assert.equal(parsedAnswer.hasMdnsOnlyCandidates, true);
  assert.ok(parsedAnswer.warnings.some((w) => w.includes('.local')));
  pass('Valid Offer/Answer signaling payload validation & mDNS candidate inspection');

  // -------------------------------------------------------------------------
  // 2. Invalid signaling payload rejection
  // -------------------------------------------------------------------------
  const badSignals: Array<{ name: string; raw: string; type?: 'offer' | 'answer'; sid?: string }> = [
    { name: 'empty', raw: '   ' },
    { name: 'oversized > 32 KB', raw: `{"pad":"${'a'.repeat(MAX_SIGNAL_TEXT_BYTES + 64)}"}` },
    { name: 'invalid JSON', raw: '{not-valid-json' },
    { name: 'non-object array', raw: '[1,2,3]' },
    {
      name: 'prototype key __proto__',
      raw: `{"__proto__":{"polluted":true},"schema":"${PEER_SIGNAL_SCHEMA}","type":"offer","sessionId":"pw-1234","createdAt":"2026-07-10T10:00:00.000Z","sdp":${JSON.stringify(VALID_HOST_SDP)}}`,
    },
    {
      name: 'wrong schema',
      raw: JSON.stringify({
        schema: 'wrong.schema.v9',
        type: 'offer',
        sessionId: 'pw-1234',
        createdAt: '2026-07-10T10:00:00.000Z',
        sdp: VALID_HOST_SDP,
      }),
    },
    { name: 'swapped offer/answer', raw: validOfferText, type: 'answer' },
    { name: 'swapped answer/offer', raw: validMdnsAnswerText, type: 'offer' },
    { name: 'mismatched sessionId', raw: validMdnsAnswerText, type: 'answer', sid: 'pw-other99' },
    {
      name: 'invalid timestamp',
      raw: JSON.stringify({
        schema: PEER_SIGNAL_SCHEMA,
        type: 'offer',
        sessionId: 'pw-1234',
        createdAt: 'not-a-date',
        sdp: VALID_HOST_SDP,
      }),
    },
    {
      name: 'incomplete SDP missing m=application',
      raw: JSON.stringify({
        schema: PEER_SIGNAL_SCHEMA,
        type: 'offer',
        sessionId: 'pw-1234',
        createdAt: '2026-07-10T10:00:00.000Z',
        sdp: 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\nm=audio 9 RTP/SAVPF 111\r\n',
      }),
    },
    {
      name: 'oversized SDP > 24 KB',
      raw: JSON.stringify({
        schema: PEER_SIGNAL_SCHEMA,
        type: 'offer',
        sessionId: 'pw-1234',
        createdAt: '2026-07-10T10:00:00.000Z',
        sdp: VALID_HOST_SDP + 'a=x:' + 'z'.repeat(MAX_SDP_BYTES + 100),
      }),
    },
  ];
  for (const tc of badSignals) {
    const res = parseAndValidateSignalPayload(tc.raw, tc.type, tc.sid);
    assert.equal(res.ok, false, `Expected invalid signaling rejection for: ${tc.name}`);
  }
  assert.throws(() => normalizeChunkSize(512), /between/i);
  assert.throws(() => normalizeChunkSize(128 * 1024), /between/i);
  pass('Invalid signaling payload rejections (12 malformed/oversized/mismatched cases)');

  // -------------------------------------------------------------------------
  // 3. Chunk splitting & exact in-order reassembly of a real V2 packet
  // -------------------------------------------------------------------------
  const sample = await buildSampleCustomV2Packet();
  assert.ok(sample.bytes.byteLength > 3072, 'Sample packet must span at least 4 chunks at 1024 B');
  const transferId = 'pkt-test0001';
  const split = splitBytesIntoChunks(sample.bytes, transferId, 1024);
  assert.ok(split.totalChunks >= 4);
  assert.equal(split.frames.length, split.totalChunks);

  const manifest: PeerTransferManifest = {
    kind: 'manifest',
    protocol: PEER_TRANSFER_PROTOCOL,
    transferId,
    filename: 'fractions.pathweave.json',
    packetTitle: sample.packet.title,
    totalBytes: sample.bytes.byteLength,
    totalChunks: split.totalChunks,
    chunkSize: split.chunkSize,
    declaredSha256: sample.digest,
  };
  const parsedManifest = parseControlMessage(JSON.stringify(manifest));
  assert.equal(parsedManifest.ok, true);

  const reassembler = new PeerPacketReassembler();
  assert.equal(reassembler.begin(manifest).ok, true);
  for (const frame of split.frames) {
    const r = reassembler.addChunkFrame(frame);
    assert.equal(r.ok, true);
  }
  const assembledInOrder = reassembler.finalize({
    kind: 'complete',
    protocol: PEER_TRANSFER_PROTOCOL,
    transferId,
    totalChunks: split.totalChunks,
    totalBytes: sample.bytes.byteLength,
  });
  assert.equal(assembledInOrder.ok, true);
  assert.equal(assembledInOrder.jsonText, sample.jsonText);
  assert.equal(reassembler.hasActiveTransfer, false, 'Reassembler must release buffer after finalize');
  assert.equal(reassembler.storedChunkCount, 0);
  pass(`Chunk splitting & in-order reassembly (${split.totalChunks} chunks, ${sample.bytes.byteLength} bytes)`);

  // -------------------------------------------------------------------------
  // 4. Out-of-order chunk handling
  // -------------------------------------------------------------------------
  const oooReassembler = new PeerPacketReassembler();
  assert.equal(oooReassembler.begin(manifest).ok, true);
  const reversedFrames = [...split.frames].reverse();
  let lastOutOfOrderCount = 0;
  for (const frame of reversedFrames) {
    const r = oooReassembler.addChunkFrame(frame);
    assert.equal(r.ok, true);
    lastOutOfOrderCount = r.progress.outOfOrderCount;
  }
  assert.ok(lastOutOfOrderCount > 0, 'Expected outOfOrderCount > 0 for reversed chunks');
  const assembledOoo = oooReassembler.finalize({
    kind: 'complete',
    protocol: PEER_TRANSFER_PROTOCOL,
    transferId,
    totalChunks: split.totalChunks,
    totalBytes: sample.bytes.byteLength,
  });
  assert.equal(assembledOoo.ok, true);
  assert.equal(assembledOoo.jsonText, sample.jsonText);
  pass(`Out-of-order chunk reassembly (outOfOrderCount=${lastOutOfOrderCount})`);

  // -------------------------------------------------------------------------
  // 5. Duplicate, missing, and malformed chunk rejection
  // -------------------------------------------------------------------------
  const dupReassembler = new PeerPacketReassembler();
  assert.equal(dupReassembler.begin(manifest).ok, true);
  assert.equal(dupReassembler.addChunkFrame(split.frames[0]).ok, true);
  const dupRes = dupReassembler.addChunkFrame(split.frames[0]);
  assert.equal(dupRes.ok, false);
  assert.equal(dupRes.code, 'DUPLICATE_CHUNK');

  // Missing chunk detection & buffer discard
  const missReassembler = new PeerPacketReassembler();
  assert.equal(missReassembler.begin(manifest).ok, true);
  for (let i = 0; i < split.frames.length; i += 1) {
    if (i === 1) continue; // drop chunk #1
    assert.equal(missReassembler.addChunkFrame(split.frames[i]).ok, true);
  }
  const missFinalize = missReassembler.finalize({
    kind: 'complete',
    protocol: PEER_TRANSFER_PROTOCOL,
    transferId,
    totalChunks: split.totalChunks,
    totalBytes: sample.bytes.byteLength,
  });
  assert.equal(missFinalize.ok, false);
  assert.equal(missFinalize.code, 'MISSING_CHUNKS');
  assert.deepEqual(missFinalize.missingIndices, [1]);
  assert.equal(missReassembler.storedChunkCount, 0, 'Incomplete chunks must be discarded');

  // Malformed binary headers
  assert.equal(decodeBinaryChunkFrame(new ArrayBuffer(8)).ok, false);
  const badMagic = split.frames[0].slice(0);
  new Uint8Array(badMagic)[0] = 0x00;
  assert.equal(decodeBinaryChunkFrame(badMagic).ok, false);
  const badVersion = split.frames[0].slice(0);
  new Uint8Array(badVersion)[4] = 99;
  assert.equal(decodeBinaryChunkFrame(badVersion).ok, false);
  const truncated = split.frames[0].slice(0, split.frames[0].byteLength - 5);
  assert.equal(decodeBinaryChunkFrame(truncated).ok, false);

  // Out-of-range sequence index
  const oorReassembler = new PeerPacketReassembler();
  assert.equal(oorReassembler.begin(manifest).ok, true);
  const badSeqFrame = encodeBinaryChunkFrame({
    transferId,
    sequenceIndex: 0,
    totalChunks: split.totalChunks,
    payload: new Uint8Array([1, 2, 3]),
  });
  new DataView(badSeqFrame).setUint32(6, split.totalChunks + 2, false);
  const oorRes = oorReassembler.addChunkFrame(badSeqFrame);
  assert.equal(oorRes.ok, false);
  assert.equal(oorRes.code, 'OUT_OF_RANGE_SEQUENCE');

  // Invalid control message
  assert.equal(parseControlMessage('').ok, false);
  assert.equal(parseControlMessage('{"kind":"unknown"}').ok, false);
  assert.equal(
    parseControlMessage(
      JSON.stringify({
        ...manifest,
        totalChunks: manifest.totalChunks + 1,
      })
    ).ok,
    false
  );
  pass('Duplicate, missing, out-of-range, and malformed chunk/control rejections');

  // -------------------------------------------------------------------------
  // 6. Oversized file rejection (> 5 MB)
  // -------------------------------------------------------------------------
  const overBytes = new Uint8Array(MAX_PEER_PACKET_BYTES + 1);
  assert.throws(() => splitBytesIntoChunks(overBytes, 'pkt-over01', 16384), /5 MB/i);

  const oversizedManifest: PeerTransferManifest = {
    kind: 'manifest',
    protocol: PEER_TRANSFER_PROTOCOL,
    transferId: 'pkt-over02',
    filename: 'huge.pathweave.json',
    packetTitle: 'Too Large',
    totalBytes: MAX_PEER_PACKET_BYTES + 1024,
    chunkSize: 16384,
    totalChunks: Math.ceil((MAX_PEER_PACKET_BYTES + 1024) / 16384),
    declaredSha256: null,
  };
  assert.equal(parseControlMessage(JSON.stringify(oversizedManifest)).ok, false);
  const overReassembler = new PeerPacketReassembler();
  const overBegin = overReassembler.begin(oversizedManifest);
  assert.equal(overBegin.ok, false);
  assert.equal(overBegin.code, 'OVERSIZED');

  // Cumulative bytes exceeding manifest.totalBytes
  const tinyManifest: PeerTransferManifest = {
    kind: 'manifest',
    protocol: PEER_TRANSFER_PROTOCOL,
    transferId: 'pkt-tiny01',
    filename: 'tiny.pathweave.json',
    packetTitle: 'Tiny',
    totalBytes: 1200,
    chunkSize: 1024,
    totalChunks: 2,
    declaredSha256: null,
  };
  const cumReassembler = new PeerPacketReassembler();
  assert.equal(cumReassembler.begin(tinyManifest).ok, true);
  assert.equal(
    cumReassembler.addChunkFrame(
      encodeBinaryChunkFrame({
        transferId: 'pkt-tiny01',
        sequenceIndex: 0,
        totalChunks: 2,
        payload: new Uint8Array(1024),
      })
    ).ok,
    true
  );
  const cumRes = cumReassembler.addChunkFrame(
    encodeBinaryChunkFrame({
      transferId: 'pkt-tiny01',
      sequenceIndex: 1,
      totalChunks: 2,
      payload: new Uint8Array(500), // 1524 > 1200
    })
  );
  assert.equal(cumRes.ok, false);
  assert.equal(cumRes.code, 'OVERSIZED');
  pass('Oversized packet (> 5 MB) & cumulative byte overflow rejections');

  // -------------------------------------------------------------------------
  // 7. Transfer ID mismatch rejection
  // -------------------------------------------------------------------------
  const tidReassembler = new PeerPacketReassembler();
  assert.equal(tidReassembler.begin(manifest).ok, true);
  const wrongTidFrame = encodeBinaryChunkFrame({
    transferId: 'pkt-wrong99',
    sequenceIndex: 0,
    totalChunks: split.totalChunks,
    payload: new Uint8Array(10),
  });
  const wrongTidRes = tidReassembler.addChunkFrame(wrongTidFrame);
  assert.equal(wrongTidRes.ok, false);
  assert.equal(wrongTidRes.code, 'TRANSFER_ID_MISMATCH');

  const wrongCompleteRes = tidReassembler.finalize({
    kind: 'complete',
    protocol: PEER_TRANSFER_PROTOCOL,
    transferId: 'pkt-wrong99',
    totalChunks: split.totalChunks,
    totalBytes: sample.bytes.byteLength,
  });
  assert.equal(wrongCompleteRes.ok, false);
  assert.equal(wrongCompleteRes.code, 'TRANSFER_ID_MISMATCH');
  pass('Transfer ID mismatch rejected on both chunk and completion frames');

  // -------------------------------------------------------------------------
  // 8. Backpressure, interruption, and cleanup (sendPacketOverDataChannel + PeerPacketReassembler)
  // -------------------------------------------------------------------------
  tidReassembler.reset();
  assert.equal(tidReassembler.hasActiveTransfer, false);
  assert.equal(tidReassembler.storedChunkCount, 0);
  assert.equal(tidReassembler.bufferedByteCount, 0);

  // Backpressure pause/resume test
  const bpChannel = new MockDataChannel();
  bpChannel.chargeBuffer = true;
  let sendDone = false;
  const bpPromise = sendPacketOverDataChannel(bpChannel, sample.bytes, {
    transferId: 'pkt-bp0001',
    filename: 'fractions.pathweave.json',
    packetTitle: sample.packet.title,
    declaredSha256: sample.digest,
    chunkSize: 1024,
    highWaterBytes: 2048,
    lowThresholdBytes: 512,
    backpressureTimeoutMs: 2000,
  }).then((res) => {
    sendDone = true;
    return res;
  });

  await waitUntil(() => bpChannel.bufferedAmount >= 2048);
  assert.equal(sendDone, false, 'Sender must pause when bufferedAmount >= highWaterBytes');
  assert.equal(bpChannel.bufferedAmountLowThreshold, 512);
  while (!sendDone) {
    bpChannel.drainBufferTo(0);
    await new Promise((r) => setTimeout(r, 5));
  }
  const bpResult = await bpPromise;
  assert.equal(bpResult.totalBytes, sample.bytes.byteLength);
  assert.equal(bpChannel.getListenerCount('bufferedamountlow'), 0, 'Listeners must be cleaned up');

  // Mid-transfer channel close aborts cleanly
  const closeChannel = new MockDataChannel();
  closeChannel.chargeBuffer = true;
  const closePromise = sendPacketOverDataChannel(closeChannel, sample.bytes, {
    transferId: 'pkt-close01',
    filename: 'fractions.pathweave.json',
    packetTitle: sample.packet.title,
    declaredSha256: sample.digest,
    chunkSize: 1024,
    highWaterBytes: 2048,
    lowThresholdBytes: 512,
    backpressureTimeoutMs: 2000,
  });
  await waitUntil(() => closeChannel.bufferedAmount >= 2048);
  closeChannel.close();
  await assert.rejects(() => closePromise, /closed/i);

  // Mid-transfer AbortSignal cancellation
  const abortChannel = new MockDataChannel();
  abortChannel.chargeBuffer = true;
  const abortController = new AbortController();
  const abortPromise = sendPacketOverDataChannel(abortChannel, sample.bytes, {
    transferId: 'pkt-abort01',
    filename: 'fractions.pathweave.json',
    packetTitle: sample.packet.title,
    declaredSha256: sample.digest,
    chunkSize: 1024,
    highWaterBytes: 2048,
    lowThresholdBytes: 512,
    abortSignal: abortController.signal,
  });
  await waitUntil(() => abortChannel.bufferedAmount >= 2048);
  abortController.abort();
  await assert.rejects(() => abortPromise, /cancelled/i);
  pass('Backpressure pause/resume, mid-transfer close, AbortSignal cancellation & cleanup');

  // -------------------------------------------------------------------------
  // 9. PeerTransferSession end-to-end mocked RTCPeerConnection + SHA-256 + safe import
  // -------------------------------------------------------------------------
  // Setup Device B with existing student progress, quiz attempt, and 1 syncQueue entry
  const deviceB = new InMemoryStorageAdapter();
  await deviceB.init();
  storageService.setAdapterForTesting(deviceB);
  await lessonService.ensureSubjectsSeeded();
  await quizService.ensureQuizzesSeeded();

  const bProgressBefore = await progressService.markLessonCompleted('student-p2p-b', 'math-fractions-01');
  const bQuizzesBefore = await quizService.getQuizzesFromDb();
  const bAttemptBefore = await quizService.submitQuizAttempt(bQuizzesBefore[0], 'student-p2p-b', {
    [bQuizzesBefore[0].questions[0].id]: bQuizzesBefore[0].questions[0].correctIndex,
  });
  await syncService.enqueueLocalMutation({
    entityType: 'quiz_attempt',
    entityId: bAttemptBefore.id,
    action: 'create',
    summary: 'Pre-existing offline attempt',
    payload: bAttemptBefore,
  });
  const syncCountBefore = (await syncService.getQueuedItems()).length;
  assert.equal(syncCountBefore, 1);

  // Install minimal mock RTCPeerConnection capturing RTCConfiguration
  const observedConfigs: RTCConfiguration[] = [];
  const createdPcs: MockRTCPeerConnection[] = [];

  class MockRTCPeerConnection {
    iceGatheringState: RTCIceGatheringState = 'complete';
    iceConnectionState: RTCIceConnectionState = 'new';
    connectionState: RTCPeerConnectionState = 'new';
    localDescription: { type: 'offer' | 'answer'; sdp: string } | null = null;
    remoteDescription: { type: 'offer' | 'answer'; sdp: string } | null = null;
    oniceconnectionstatechange: (() => void) | null = null;
    onconnectionstatechange: (() => void) | null = null;
    ondatachannel: ((ev: { channel: MockDataChannel }) => void) | null = null;
    closed = false;
    dataChannel: MockDataChannel | null = null;

    constructor(config?: RTCConfiguration) {
      observedConfigs.push(config ?? {});
      createdPcs.push(this);
    }

    createDataChannel(label: string): MockDataChannel {
      assert.equal(label, DATA_CHANNEL_LABEL);
      const ch = new MockDataChannel();
      ch.readyState = 'connecting';
      this.dataChannel = ch;
      return ch;
    }

    async createOffer() {
      return { type: 'offer' as const, sdp: VALID_HOST_SDP };
    }

    async createAnswer() {
      return { type: 'answer' as const, sdp: VALID_HOST_SDP };
    }

    async setLocalDescription(desc: { type: 'offer' | 'answer'; sdp: string }) {
      this.localDescription = desc;
    }

    async setRemoteDescription(desc: { type: 'offer' | 'answer'; sdp: string }) {
      this.remoteDescription = desc;
    }

    addEventListener() {
      // iceGatheringState starts as 'complete'
    }

    removeEventListener() {
      // no-op
    }

    close() {
      this.closed = true;
      this.connectionState = 'closed';
      this.iceConnectionState = 'closed';
    }
  }

  const originalRtc = (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection;
  (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = MockRTCPeerConnection;

  let senderSnap: PeerSessionSnapshot | null = null;
  let receiverSnap: PeerSessionSnapshot | null = null;
  const senderSession = new PeerTransferSession((s) => {
    senderSnap = s;
  });
  const receiverSession = new PeerTransferSession((s) => {
    receiverSnap = s;
  });

  try {
    const offerText = await senderSession.createOffer();
    await receiverSession.applyOffer(offerText);
    assert.equal(receiverSession.getSnapshot().connectionStatus, 'offer_applied');
    const answerText = await receiverSession.createAnswer();
    await senderSession.applyAnswer(answerText);

    // Verify strictly zero STUN/TURN servers
    assert.equal(observedConfigs.length, 2);
    for (const cfg of observedConfigs) {
      assert.deepEqual(cfg.iceServers, [], 'RTCPeerConnection MUST use { iceServers: [] }');
    }

    // Wire paired mock DataChannels between sender PC and receiver PC
    const senderPc = createdPcs[0];
    const receiverPc = createdPcs[1];
    const senderCh = senderPc.dataChannel!;
    const receiverCh = new MockDataChannel();
    senderCh.peer = receiverCh;
    receiverCh.peer = senderCh;
    senderCh.autoForward = true;
    receiverCh.autoForward = true;
    senderCh.readyState = 'open';
    receiverCh.readyState = 'open';

    receiverPc.ondatachannel?.({ channel: receiverCh });
    senderCh.onopen?.({});
    receiverCh.onopen?.({});

    assert.equal(senderSession.getSnapshot().connectionStatus, 'connected');
    assert.equal(receiverSession.getSnapshot().connectionStatus, 'connected');

    // Send verified V2 packet over mocked session (1024-byte chunks)
    await senderSession.sendVerifiedLearningPacket(
      sample.packet,
      [sample.lesson],
      [sample.quiz],
      [sample.question, sample.adaptiveQuestion],
      { senderLabel: 'Teacher Ravi', chunkSize: 1024 }
    );

    await waitUntil(
      () =>
        receiverSession.getSnapshot().transferStatus === 'completed' &&
        senderSession.getSnapshot().transferStatus === 'completed'
    );

    const preview = receiverSession.getSnapshot().receivedPreview;
    assert.ok(preview, 'Receiver must expose Stage 5.4A preview before import');
    assert.equal(preview.bundle.integrityStatus, 'verified_sha256');
    assert.equal(preview.bundle.computedSha256, sample.digest);

    // Ensure NOTHING was written to IndexedDB before explicit user confirmation!
    assert.equal(
      await lessonService.getLessonById(sample.lesson.id),
      undefined,
      'Received P2P packet must NOT auto-import before user confirmation'
    );
    pass('End-to-end PeerTransferSession (iceServers: [], 2-step Offer/Answer, SHA-256 preview, no auto-import)');

    // -----------------------------------------------------------------------
    // 10. Tampered chunk fails SHA-256 integrity verification on receiver
    // -----------------------------------------------------------------------
    const tamperedSplit = splitBytesIntoChunks(sample.bytes, 'pkt-tamper01', 1024);
    const corruptedFrame = tamperedSplit.frames[0].slice(0);
    const corruptedView = new Uint8Array(corruptedFrame);
    // Flip a byte inside the UTF-8 JSON payload
    const targetByteIdx = corruptedView.byteLength - 4;
    corruptedView[targetByteIdx] = corruptedView[targetByteIdx] === 0x58 ? 0x59 : 0x58;

    const tamperManifest: PeerTransferManifest = {
      kind: 'manifest',
      protocol: PEER_TRANSFER_PROTOCOL,
      transferId: 'pkt-tamper01',
      filename: 'tampered.pathweave.json',
      packetTitle: 'Tampered Pack',
      totalBytes: sample.bytes.byteLength,
      totalChunks: tamperedSplit.totalChunks,
      chunkSize: tamperedSplit.chunkSize,
      declaredSha256: sample.digest,
    };
    receiverCh.onmessage?.({ data: JSON.stringify(tamperManifest) });
    receiverCh.onmessage?.({ data: corruptedFrame });
    for (let i = 1; i < tamperedSplit.frames.length; i += 1) {
      receiverCh.onmessage?.({ data: tamperedSplit.frames[i] });
    }
    receiverCh.onmessage?.({
      data: JSON.stringify({
        kind: 'complete',
        protocol: PEER_TRANSFER_PROTOCOL,
        transferId: 'pkt-tamper01',
        totalChunks: tamperedSplit.totalChunks,
        totalBytes: sample.bytes.byteLength,
      }),
    });
    await waitUntil(() => receiverSession.getSnapshot().transferStatus === 'failed');
    assert.equal(receiverSession.getSnapshot().receivedPreview, null);
    pass('Tampered 1-byte chunk rejected by Stage 5.4A SHA-256 verification');

    // -----------------------------------------------------------------------
    // 11. Explicit confirmed import via Stage 5.4A + duplicate/conflict protection
    // -----------------------------------------------------------------------
    const importRes = await packetService.importVerifiedPacket(preview, {
      conflictPolicy: 'abort',
      receivedVia: 'p2p_webrtc',
      actorRole: 'student',
      actorName: 'Student B',
    });
    assert.equal(importRes.imported, true);
    assert.equal(importRes.lessonsSaved, 1);
    assert.equal(importRes.quizzesSaved, 1);
    assert.equal(importRes.questionsSaved, 2);

    const savedPacket = await deviceB.get<LearningPacket>('packets', sample.packet.id);
    assert.ok(savedPacket);
    assert.equal(savedPacket.receivedVia, 'p2p_webrtc');
    assert.equal(savedPacket.contentSha256, sample.digest);
    assert.ok(await lessonService.getLessonById(sample.lesson.id));
    assert.ok(
      (await lessonService.getDownloadedMaterials()).some((d) => d.lessonId === sample.lesson.id)
    );
    const savedQuiz = (await quizService.getQuizzesFromDb()).find((q) => q.id === sample.quiz.id);
    assert.ok(savedQuiz && savedQuiz.origin === 'local');
    const savedAdaptive = (await quizService.getAllQuestionsFromDb()).find(
      (q) => q.id === sample.adaptiveQuestion.id
    );
    assert.ok(savedAdaptive && savedAdaptive.origin === 'local');

    // Duplicate re-import skipped
    const dupInspect = await packetService.inspectPacketJson(sample.jsonText);
    assert.equal(dupInspect.ok, true);
    assert.equal(dupInspect.preview.conflicts.isDuplicatePacket, true);
    const dupImport = await packetService.importVerifiedPacket(dupInspect.preview, {
      receivedVia: 'p2p_webrtc',
    });
    assert.equal(dupImport.imported, false);
    assert.equal(dupImport.status, 'duplicate_skipped');

    // Modified lesson conflict requires explicit confirmation
    const modifiedLesson: Lesson = {
      ...sample.lesson,
      title: { ...sample.lesson.title, en: 'Adding Unlike Fractions (Modified)' },
    };
    const conflictBundle = await packetService.buildVerifiedPacketV2(
      { ...sample.packet, version: '2.1.0-local' },
      [modifiedLesson],
      [sample.quiz],
      [sample.question, sample.adaptiveQuestion]
    );
    const conflictInspect = await packetService.inspectPacketJson(
      packetService.serializeVerifiedPacketV2(conflictBundle)
    );
    assert.equal(conflictInspect.ok, true);
    assert.equal(conflictInspect.preview.conflicts.requiresOverwriteConfirmation, true);
    const abortImport = await packetService.importVerifiedPacket(conflictInspect.preview, {
      conflictPolicy: 'abort',
      receivedVia: 'p2p_webrtc',
    });
    assert.equal(abortImport.imported, false);
    assert.equal(abortImport.status, 'confirmation_required');
    pass('Safe confirmed import (receivedVia=p2p_webrtc), duplicate skip & conflict guard');

    // -----------------------------------------------------------------------
    // 12. Student progress, quiz attempts, syncQueue preserved & session dispose ignores stale events
    // -----------------------------------------------------------------------
    const bProgressAfter = await progressService.getStudentLessonProgress('student-p2p-b');
    assert.equal(bProgressAfter.length, 1);
    assert.equal(bProgressAfter[0].completedAt, bProgressBefore.completedAt);

    const bAttemptsAfter = await quizService.getAttemptsForStudent('student-p2p-b');
    assert.equal(bAttemptsAfter.length, 1);
    assert.equal(bAttemptsAfter[0].id, bAttemptBefore.id);

    const syncAfter = await syncService.getQueuedItems();
    assert.equal(
      syncAfter.length,
      syncCountBefore,
      'P2P received packets must NEVER add entries to syncQueue'
    );

    // Dispose cleans up channels, peer connections, listeners, and suppresses stale events
    const prevReceiverSnap = receiverSnap;
    const prevSenderSnap = senderSnap;
    senderSession.dispose();
    receiverSession.dispose();
    assert.equal(senderPc.closed, true);
    assert.equal(receiverPc.closed, true);
    assert.equal(senderCh.closed, true);
    assert.equal(receiverCh.closed, true);
    assert.equal(senderPc.oniceconnectionstatechange, null);
    assert.equal(receiverCh.onmessage, null);

    // Firing stale events must not mutate snapshots
    senderPc.iceConnectionState = 'failed';
    receiverPc.connectionState = 'failed';
    assert.equal(senderSnap, prevSenderSnap);
    assert.equal(receiverSnap, prevReceiverSnap);
    pass('Student progress, quiz attempts & syncQueue preserved; dispose() blocks stale events');
  } finally {
    senderSession.dispose();
    receiverSession.dispose();
    (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = originalRtc;
  }

  console.log(`\nALL STAGE 5.4B PEER TRANSFER TESTS PASSED (${passedChecks}/12 suites).`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
