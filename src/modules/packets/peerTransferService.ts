import { LearningPacket, Lesson, Quiz, StoredQuizQuestion } from '../../types/domain';
import { constantTimeHexEqual, isValidSha256Hex } from './packetCrypto';
import { PacketImportPreview, packetService } from './packetService';
import { MAX_PACKET_BYTES } from './packetValidation';

export const PEER_SIGNAL_SCHEMA = 'pathweave.webrtc-signal.v1' as const;
export const PEER_TRANSFER_PROTOCOL = 'pathweave.p2p-transfer.v1' as const;
export const DATA_CHANNEL_LABEL = 'pathweave-packet-v1';

export const MAX_PEER_PACKET_BYTES = MAX_PACKET_BYTES; // 5 MB shared hard limit with Stage 5.4A
export const DEFAULT_CHUNK_SIZE_BYTES = 16 * 1024; // 16 KB cross-browser safe SCTP chunk
export const MIN_CHUNK_SIZE_BYTES = 1024;
export const MAX_CHUNK_SIZE_BYTES = 64 * 1024;

export const MAX_SIGNAL_TEXT_BYTES = 32 * 1024; // 32 KB hard cap for pasted offer/answer JSON
export const MAX_SDP_BYTES = 24 * 1024; // 24 KB hard cap for SDP text

export const BUFFERED_AMOUNT_HIGH_WATER_BYTES = 256 * 1024; // 256 KB backpressure pause point
export const BUFFERED_AMOUNT_LOW_THRESHOLD_BYTES = 64 * 1024; // 64 KB resume threshold

export const DEFAULT_ICE_GATHER_TIMEOUT_MS = 4500;
export const DEFAULT_CONNECT_TIMEOUT_MS = 60000;
export const DEFAULT_TRANSFER_STALL_TIMEOUT_MS = 15000;
export const DEFAULT_BACKPRESSURE_TIMEOUT_MS = 15000;

const SAFE_ID_PATTERN = /^[A-Za-z0-9._-]{4,64}$/;
const SAFE_FILENAME_PATTERN = /^[A-Za-z0-9._-]{1,120}$/;

// Binary chunk header layout:
// [0..3]   magic "PWC1" (4 bytes)
// [4]      protocol version = 1 (1 byte)
// [5]      transferId byte length (uint8, 4..64)
// [6..9]   sequenceIndex (uint32 BE)
// [10..13] totalChunks (uint32 BE)
// [14..17] payloadByteLength (uint32 BE)
// [18..18+idLen-1] transferId UTF-8 bytes
// [18+idLen..end]  raw chunk payload bytes
const CHUNK_MAGIC_0 = 0x50; // 'P'
const CHUNK_MAGIC_1 = 0x57; // 'W'
const CHUNK_MAGIC_2 = 0x43; // 'C'
const CHUNK_MAGIC_3 = 0x31; // '1'
const CHUNK_BINARY_VERSION = 1;
const CHUNK_FIXED_HEADER_BYTES = 18;

const textEncoder = new TextEncoder();

export type PeerRole = 'sender' | 'receiver';

export type PeerConnectionStatus =
  | 'idle'
  | 'gathering_offer'
  | 'awaiting_answer'
  | 'offer_applied'
  | 'gathering_answer'
  | 'connecting'
  | 'connected'
  | 'disconnected'
  | 'failed'
  | 'closed';

export type PeerTransferStatus =
  | 'idle'
  | 'preparing'
  | 'sending'
  | 'awaiting_ack'
  | 'receiving'
  | 'verifying'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface PeerSignalPayload {
  schema: typeof PEER_SIGNAL_SCHEMA;
  type: 'offer' | 'answer';
  sessionId: string;
  createdAt: string;
  sdp: string;
  candidateCount: number;
}

export interface ParsedSignalResult {
  ok: true;
  signal: PeerSignalPayload;
  hasMdnsOnlyCandidates: boolean;
  warnings: string[];
}

export type SignalValidationResult =
  | ParsedSignalResult
  | { ok: false; error: string };

export interface PeerTransferManifest {
  kind: 'manifest';
  protocol: typeof PEER_TRANSFER_PROTOCOL;
  transferId: string;
  filename: string;
  packetTitle: string;
  totalBytes: number;
  totalChunks: number;
  chunkSize: number;
  declaredSha256: string | null;
}

export interface PeerTransferCompleteMessage {
  kind: 'complete';
  protocol: typeof PEER_TRANSFER_PROTOCOL;
  transferId: string;
  totalChunks: number;
  totalBytes: number;
}

export interface PeerTransferAckMessage {
  kind: 'ack';
  protocol: typeof PEER_TRANSFER_PROTOCOL;
  transferId: string;
  status: 'received_verified' | 'rejected';
  message?: string;
}

export interface PeerTransferAbortMessage {
  kind: 'abort';
  protocol: typeof PEER_TRANSFER_PROTOCOL;
  transferId: string;
  reason: string;
}

export type PeerControlMessage =
  | PeerTransferManifest
  | PeerTransferCompleteMessage
  | PeerTransferAckMessage
  | PeerTransferAbortMessage;

export interface BinaryChunkFrameInput {
  transferId: string;
  sequenceIndex: number;
  totalChunks: number;
  payload: Uint8Array;
}

export interface DecodedBinaryChunkFrame {
  transferId: string;
  sequenceIndex: number;
  totalChunks: number;
  payload: Uint8Array;
}

export type ChunkDecodeResult =
  | { ok: true; frame: DecodedBinaryChunkFrame }
  | { ok: false; code: 'MALFORMED_CHUNK'; error: string };

export interface PeerTransferProgress {
  transferId: string;
  filename: string;
  packetTitle: string;
  bytesTransferred: number;
  totalBytes: number;
  chunksTransferred: number;
  totalChunks: number;
  percentage: number;
  outOfOrderCount: number;
}

export type ReassemblerErrorCode =
  | 'NO_ACTIVE_TRANSFER'
  | 'INVALID_MANIFEST'
  | 'OVERSIZED'
  | 'MALFORMED_CHUNK'
  | 'TRANSFER_ID_MISMATCH'
  | 'TOTAL_CHUNKS_MISMATCH'
  | 'OUT_OF_RANGE_SEQUENCE'
  | 'INVALID_CHUNK_SIZE'
  | 'DUPLICATE_CHUNK'
  | 'MISSING_CHUNKS'
  | 'BYTE_LENGTH_MISMATCH'
  | 'INVALID_UTF8';

export type ReassemblerChunkResult =
  | { ok: true; progress: PeerTransferProgress }
  | { ok: false; code: ReassemblerErrorCode; error: string };

export type ReassemblerFinalizeResult =
  | {
      ok: true;
      transferId: string;
      filename: string;
      packetTitle: string;
      totalBytes: number;
      declaredSha256: string | null;
      bytes: Uint8Array;
      jsonText: string;
    }
  | {
      ok: false;
      code: ReassemblerErrorCode;
      error: string;
      missingIndices?: number[];
    };

export interface DataChannelLike {
  readonly readyState: string;
  binaryType: string;
  readonly bufferedAmount: number;
  bufferedAmountLowThreshold: number;
  send(data: string | ArrayBuffer): void;
  close(): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
}

export interface PeerSessionSnapshot {
  role: PeerRole | null;
  sessionId: string | null;
  connectionStatus: PeerConnectionStatus;
  transferStatus: PeerTransferStatus;
  statusMessage: string;
  errorMessage: string | null;
  warnings: string[];
  localSignalText: string | null;
  localCandidateCount: number;
  hasMdnsOnlyCandidates: boolean;
  progress: PeerTransferProgress | null;
  receivedPreview: PacketImportPreview | null;
  receivedFilename: string | null;
  remoteAckMessage: string | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasUnsafePrototypeKeys(obj: Record<string, unknown>): boolean {
  for (const key of Object.keys(obj)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      return true;
    }
  }
  return false;
}

export function createTransferId(prefix = 'tx'): string {
  const cleanPrefix = prefix.replace(/[^A-Za-z0-9]/g, '').slice(0, 8) || 'tx';
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.randomUUID === 'function') {
    return `${cleanPrefix}-${globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
  }
  return `${cleanPrefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function isWebRtcSupported(): boolean {
  return (
    typeof globalThis !== 'undefined' &&
    typeof (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection === 'function'
  );
}

export function normalizeChunkSize(requested?: number): number {
  if (requested === undefined) {
    return DEFAULT_CHUNK_SIZE_BYTES;
  }
  if (!Number.isInteger(requested) || requested < MIN_CHUNK_SIZE_BYTES || requested > MAX_CHUNK_SIZE_BYTES) {
    throw new Error(
      `Chunk size must be an integer between ${MIN_CHUNK_SIZE_BYTES} and ${MAX_CHUNK_SIZE_BYTES} bytes.`
    );
  }
  return requested;
}

export function inspectSdpCandidates(sdp: string): {
  candidateCount: number;
  hostCandidateCount: number;
  mdnsCandidateCount: number;
  hasMdnsOnlyCandidates: boolean;
} {
  const lines = sdp.split(/\r?\n/);
  let candidateCount = 0;
  let hostCandidateCount = 0;
  let mdnsCandidateCount = 0;

  for (const line of lines) {
    if (!line.startsWith('a=candidate:')) {
      continue;
    }
    candidateCount += 1;
    if (line.includes(' typ host')) {
      hostCandidateCount += 1;
    }
    if (/\.local(?:\s|$)/i.test(line)) {
      mdnsCandidateCount += 1;
    }
  }

  return {
    candidateCount,
    hostCandidateCount,
    mdnsCandidateCount,
    hasMdnsOnlyCandidates: candidateCount > 0 && mdnsCandidateCount === candidateCount,
  };
}

export function serializeSignalPayload(signal: PeerSignalPayload): string {
  return JSON.stringify(signal);
}

export function parseAndValidateSignalPayload(
  rawText: string,
  expectedType?: 'offer' | 'answer',
  expectedSessionId?: string
): SignalValidationResult {
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    return { ok: false, error: 'Signaling payload is empty.' };
  }

  const trimmed = rawText.trim();
  if (textEncoder.encode(trimmed).byteLength > MAX_SIGNAL_TEXT_BYTES) {
    return {
      ok: false,
      error: `Signaling payload exceeds maximum size of ${Math.round(MAX_SIGNAL_TEXT_BYTES / 1024)} KB.`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      ok: false,
      error: 'Signaling payload is not valid JSON. Copy the entire offer/answer text.',
    };
  }

  if (!isPlainObject(parsed) || hasUnsafePrototypeKeys(parsed)) {
    return { ok: false, error: 'Signaling payload must be a plain JSON object.' };
  }

  if (parsed.schema !== PEER_SIGNAL_SCHEMA) {
    return {
      ok: false,
      error: `Unsupported signaling format. Expected "${PEER_SIGNAL_SCHEMA}".`,
    };
  }

  if (parsed.type !== 'offer' && parsed.type !== 'answer') {
    return { ok: false, error: 'Signaling payload type must be "offer" or "answer".' };
  }

  if (expectedType && parsed.type !== expectedType) {
    return {
      ok: false,
      error:
        expectedType === 'offer'
          ? 'Expected an Offer from the sender, but received an Answer.'
          : 'Expected an Answer from the receiver, but received an Offer.',
    };
  }

  if (typeof parsed.sessionId !== 'string' || !SAFE_ID_PATTERN.test(parsed.sessionId.trim())) {
    return { ok: false, error: 'Signaling sessionId is missing or invalid.' };
  }
  const sessionId = parsed.sessionId.trim();

  if (expectedSessionId && sessionId !== expectedSessionId) {
    return {
      ok: false,
      error: 'This answer belongs to a different transfer session. Re-copy the matching answer.',
    };
  }

  if (typeof parsed.createdAt !== 'string' || !Number.isFinite(Date.parse(parsed.createdAt))) {
    return { ok: false, error: 'Signaling createdAt timestamp is missing or invalid.' };
  }
  const createdAt = new Date(Date.parse(parsed.createdAt)).toISOString();

  if (typeof parsed.sdp !== 'string' || parsed.sdp.trim().length === 0) {
    return { ok: false, error: 'Signaling SDP description is missing.' };
  }
  const sdp = parsed.sdp;
  if (textEncoder.encode(sdp).byteLength > MAX_SDP_BYTES) {
    return {
      ok: false,
      error: `Signaling SDP exceeds maximum size of ${Math.round(MAX_SDP_BYTES / 1024)} KB.`,
    };
  }

  // Ensure it is a valid DataChannel SDP (no bare audio/video-only injection)
  const hasVersion = /^v=0\r?$/m.test(sdp);
  const hasOrigin = /^o=/m.test(sdp);
  const hasAppMedia = /^m=application\s/m.test(sdp);
  const hasIceUfrag = /^a=ice-ufrag:\S+/m.test(sdp);
  const hasIcePwd = /^a=ice-pwd:\S+/m.test(sdp);
  const hasFingerprint = /^a=fingerprint:\S+/m.test(sdp);

  if (!hasVersion || !hasOrigin || !hasAppMedia || !hasIceUfrag || !hasIcePwd || !hasFingerprint) {
    return {
      ok: false,
      error: 'Signaling SDP is incomplete or does not describe a valid WebRTC DataChannel.',
    };
  }

  const candidateStats = inspectSdpCandidates(sdp);
  if (
    parsed.candidateCount !== undefined &&
    (typeof parsed.candidateCount !== 'number' ||
      !Number.isInteger(parsed.candidateCount) ||
      parsed.candidateCount < 0)
  ) {
    return { ok: false, error: 'Signaling candidateCount must be a non-negative integer.' };
  }

  const warnings: string[] = [];
  if (candidateStats.candidateCount === 0) {
    warnings.push(
      'No local ICE network candidates were found in this code. Ensure both devices are connected to the same Wi-Fi router or hotspot.'
    );
  } else if (candidateStats.hasMdnsOnlyCandidates) {
    warnings.push(
      'Only obfuscated .local (mDNS) addresses were gathered. Some routers or hotspots block .local resolution; if connection fails, use the File Export/Import tab.'
    );
  }

  return {
    ok: true,
    signal: {
      schema: PEER_SIGNAL_SCHEMA,
      type: parsed.type,
      sessionId,
      createdAt,
      sdp,
      candidateCount: candidateStats.candidateCount,
    },
    hasMdnsOnlyCandidates: candidateStats.hasMdnsOnlyCandidates,
    warnings,
  };
}

export function encodeBinaryChunkFrame(input: BinaryChunkFrameInput): ArrayBuffer {
  if (!SAFE_ID_PATTERN.test(input.transferId)) {
    throw new Error('Invalid transferId for binary chunk frame.');
  }
  const idBytes = textEncoder.encode(input.transferId);
  if (idBytes.byteLength < 4 || idBytes.byteLength > 64) {
    throw new Error('transferId byte length out of range (4..64).');
  }
  if (!Number.isInteger(input.totalChunks) || input.totalChunks < 1) {
    throw new Error('totalChunks must be a positive integer.');
  }
  if (
    !Number.isInteger(input.sequenceIndex) ||
    input.sequenceIndex < 0 ||
    input.sequenceIndex >= input.totalChunks
  ) {
    throw new Error('sequenceIndex is out of range.');
  }
  const payloadLen = input.payload.byteLength;
  if (payloadLen < 1 || payloadLen > MAX_CHUNK_SIZE_BYTES) {
    throw new Error(`Chunk payload length must be between 1 and ${MAX_CHUNK_SIZE_BYTES} bytes.`);
  }

  const totalFrameBytes = CHUNK_FIXED_HEADER_BYTES + idBytes.byteLength + payloadLen;
  const buffer = new ArrayBuffer(totalFrameBytes);
  const view = new DataView(buffer);
  const out = new Uint8Array(buffer);

  view.setUint8(0, CHUNK_MAGIC_0);
  view.setUint8(1, CHUNK_MAGIC_1);
  view.setUint8(2, CHUNK_MAGIC_2);
  view.setUint8(3, CHUNK_MAGIC_3);
  view.setUint8(4, CHUNK_BINARY_VERSION);
  view.setUint8(5, idBytes.byteLength);
  view.setUint32(6, input.sequenceIndex, false);
  view.setUint32(10, input.totalChunks, false);
  view.setUint32(14, payloadLen, false);

  out.set(idBytes, CHUNK_FIXED_HEADER_BYTES);
  out.set(input.payload, CHUNK_FIXED_HEADER_BYTES + idBytes.byteLength);

  return buffer;
}

export function decodeBinaryChunkFrame(buffer: ArrayBuffer): ChunkDecodeResult {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < CHUNK_FIXED_HEADER_BYTES + 4) {
    return { ok: false, code: 'MALFORMED_CHUNK', error: 'Binary chunk frame is too short.' };
  }

  const view = new DataView(buffer);
  if (
    view.getUint8(0) !== CHUNK_MAGIC_0 ||
    view.getUint8(1) !== CHUNK_MAGIC_1 ||
    view.getUint8(2) !== CHUNK_MAGIC_2 ||
    view.getUint8(3) !== CHUNK_MAGIC_3
  ) {
    return { ok: false, code: 'MALFORMED_CHUNK', error: 'Binary chunk header magic is invalid.' };
  }

  const version = view.getUint8(4);
  if (version !== CHUNK_BINARY_VERSION) {
    return {
      ok: false,
      code: 'MALFORMED_CHUNK',
      error: `Unsupported binary chunk protocol version (${version}).`,
    };
  }

  const idLen = view.getUint8(5);
  if (idLen < 4 || idLen > 64) {
    return { ok: false, code: 'MALFORMED_CHUNK', error: 'Invalid transferId length in chunk.' };
  }

  const sequenceIndex = view.getUint32(6, false);
  const totalChunks = view.getUint32(10, false);
  const payloadLen = view.getUint32(14, false);

  const expectedFrameBytes = CHUNK_FIXED_HEADER_BYTES + idLen + payloadLen;
  if (buffer.byteLength !== expectedFrameBytes) {
    return {
      ok: false,
      code: 'MALFORMED_CHUNK',
      error: 'Binary chunk byte length does not match header.',
    };
  }

  let transferId: string;
  try {
    transferId = new TextDecoder('utf-8', { fatal: true }).decode(
      new Uint8Array(buffer, CHUNK_FIXED_HEADER_BYTES, idLen)
    );
  } catch {
    return { ok: false, code: 'MALFORMED_CHUNK', error: 'Invalid UTF-8 transferId in chunk.' };
  }

  if (!SAFE_ID_PATTERN.test(transferId)) {
    return { ok: false, code: 'MALFORMED_CHUNK', error: 'Chunk transferId failed validation.' };
  }

  // Copy slice out of the incoming buffer so retained chunks hold only payload bytes
  const payload = new Uint8Array(payloadLen);
  payload.set(new Uint8Array(buffer, CHUNK_FIXED_HEADER_BYTES + idLen, payloadLen));

  return {
    ok: true,
    frame: {
      transferId,
      sequenceIndex,
      totalChunks,
      payload,
    },
  };
}

export function splitBytesIntoChunks(
  bytes: Uint8Array,
  transferId: string,
  requestedChunkSize = DEFAULT_CHUNK_SIZE_BYTES
): { totalChunks: number; chunkSize: number; frames: ArrayBuffer[] } {
  const chunkSize = normalizeChunkSize(requestedChunkSize);
  if (bytes.byteLength === 0) {
    throw new Error('Cannot transfer an empty packet.');
  }
  if (bytes.byteLength > MAX_PEER_PACKET_BYTES) {
    throw new Error(
      `Packet size (${bytes.byteLength} bytes) exceeds maximum allowed limit of ${MAX_PEER_PACKET_BYTES} bytes (5 MB).`
    );
  }
  if (!SAFE_ID_PATTERN.test(transferId)) {
    throw new Error('Invalid transferId.');
  }

  const totalChunks = Math.ceil(bytes.byteLength / chunkSize);
  const frames: ArrayBuffer[] = [];
  for (let i = 0; i < totalChunks; i += 1) {
    const start = i * chunkSize;
    const end = Math.min(start + chunkSize, bytes.byteLength);
    frames.push(
      encodeBinaryChunkFrame({
        transferId,
        sequenceIndex: i,
        totalChunks,
        payload: bytes.subarray(start, end),
      })
    );
  }
  return { totalChunks, chunkSize, frames };
}

export function parseControlMessage(
  rawText: string
): { ok: true; message: PeerControlMessage } | { ok: false; error: string } {
  if (typeof rawText !== 'string' || rawText.length === 0 || rawText.length > 8192) {
    return { ok: false, error: 'Control message is empty or exceeds maximum length.' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, error: 'Control message is not valid JSON.' };
  }

  if (!isPlainObject(parsed) || hasUnsafePrototypeKeys(parsed)) {
    return { ok: false, error: 'Control message must be a JSON object.' };
  }

  if (parsed.protocol !== PEER_TRANSFER_PROTOCOL) {
    return { ok: false, error: 'Unsupported peer transfer protocol version.' };
  }

  if (typeof parsed.transferId !== 'string' || !SAFE_ID_PATTERN.test(parsed.transferId)) {
    return { ok: false, error: 'Control message transferId is invalid.' };
  }
  const transferId = parsed.transferId;

  switch (parsed.kind) {
    case 'manifest': {
      if (typeof parsed.filename !== 'string' || !SAFE_FILENAME_PATTERN.test(parsed.filename)) {
        return { ok: false, error: 'Transfer manifest filename is invalid.' };
      }
      if (
        typeof parsed.packetTitle !== 'string' ||
        parsed.packetTitle.trim().length === 0 ||
        parsed.packetTitle.trim().length > 200
      ) {
        return { ok: false, error: 'Transfer manifest packetTitle is invalid.' };
      }
      const totalBytes = parsed.totalBytes;
      const chunkSize = parsed.chunkSize;
      const totalChunks = parsed.totalChunks;
      if (
        typeof totalBytes !== 'number' ||
        !Number.isInteger(totalBytes) ||
        totalBytes < 1
      ) {
        return { ok: false, error: 'Transfer manifest totalBytes must be a positive integer.' };
      }
      if (totalBytes > MAX_PEER_PACKET_BYTES) {
        return {
          ok: false,
          error: `Incoming transfer (${(totalBytes / (1024 * 1024)).toFixed(2)} MB) exceeds the 5 MB limit.`,
        };
      }
      if (
        typeof chunkSize !== 'number' ||
        !Number.isInteger(chunkSize) ||
        chunkSize < MIN_CHUNK_SIZE_BYTES ||
        chunkSize > MAX_CHUNK_SIZE_BYTES
      ) {
        return { ok: false, error: 'Transfer manifest chunkSize is out of allowed range.' };
      }
      const expectedTotalChunks = Math.ceil(totalBytes / chunkSize);
      if (
        typeof totalChunks !== 'number' ||
        !Number.isInteger(totalChunks) ||
        totalChunks !== expectedTotalChunks
      ) {
        return { ok: false, error: 'Transfer manifest totalChunks does not match totalBytes/chunkSize.' };
      }

      let declaredSha256: string | null = null;
      if (parsed.declaredSha256 !== null && parsed.declaredSha256 !== undefined) {
        if (!isValidSha256Hex(parsed.declaredSha256)) {
          return { ok: false, error: 'Transfer manifest declaredSha256 is malformed.' };
        }
        declaredSha256 = parsed.declaredSha256.trim().toLowerCase();
      }

      return {
        ok: true,
        message: {
          kind: 'manifest',
          protocol: PEER_TRANSFER_PROTOCOL,
          transferId,
          filename: parsed.filename,
          packetTitle: parsed.packetTitle.trim(),
          totalBytes,
          totalChunks,
          chunkSize,
          declaredSha256,
        },
      };
    }

    case 'complete': {
      if (
        typeof parsed.totalChunks !== 'number' ||
        !Number.isInteger(parsed.totalChunks) ||
        parsed.totalChunks < 1 ||
        typeof parsed.totalBytes !== 'number' ||
        !Number.isInteger(parsed.totalBytes) ||
        parsed.totalBytes < 1 ||
        parsed.totalBytes > MAX_PEER_PACKET_BYTES
      ) {
        return { ok: false, error: 'Transfer complete message contains invalid counts.' };
      }
      return {
        ok: true,
        message: {
          kind: 'complete',
          protocol: PEER_TRANSFER_PROTOCOL,
          transferId,
          totalChunks: parsed.totalChunks,
          totalBytes: parsed.totalBytes,
        },
      };
    }

    case 'ack': {
      if (parsed.status !== 'received_verified' && parsed.status !== 'rejected') {
        return { ok: false, error: 'Transfer ack status is invalid.' };
      }
      const message =
        typeof parsed.message === 'string' ? parsed.message.trim().slice(0, 240) : undefined;
      return {
        ok: true,
        message: {
          kind: 'ack',
          protocol: PEER_TRANSFER_PROTOCOL,
          transferId,
          status: parsed.status,
          ...(message ? { message } : {}),
        },
      };
    }

    case 'abort': {
      const reason =
        typeof parsed.reason === 'string' && parsed.reason.trim().length > 0
          ? parsed.reason.trim().slice(0, 240)
          : 'Transfer was cancelled by peer.';
      return {
        ok: true,
        message: {
          kind: 'abort',
          protocol: PEER_TRANSFER_PROTOCOL,
          transferId,
          reason,
        },
      };
    }

    default:
      return { ok: false, error: 'Unknown peer control message kind.' };
  }
}

/**
 * In-memory receiver reassembler.
 * Never persists incomplete transfers to IndexedDB.
 * Accepts out-of-order binary chunks, rejects duplicates, mismatched transfer IDs,
 * malformed headers, oversized bytes, and missing chunks.
 */
export class PeerPacketReassembler {
  private manifest: PeerTransferManifest | null = null;
  private chunks = new Map<number, Uint8Array>();
  private receivedBytes = 0;
  private highestSequenceSeen = -1;
  private outOfOrderCount = 0;

  get hasActiveTransfer(): boolean {
    return this.manifest !== null;
  }

  get activeTransferId(): string | null {
    return this.manifest?.transferId ?? null;
  }

  get storedChunkCount(): number {
    return this.chunks.size;
  }

  get bufferedByteCount(): number {
    return this.receivedBytes;
  }

  begin(manifest: PeerTransferManifest): { ok: true } | { ok: false; code: ReassemblerErrorCode; error: string } {
    this.reset();

    if (!SAFE_ID_PATTERN.test(manifest.transferId)) {
      return { ok: false, code: 'INVALID_MANIFEST', error: 'Manifest transferId is invalid.' };
    }
    if (!Number.isInteger(manifest.totalBytes) || manifest.totalBytes < 1) {
      return { ok: false, code: 'INVALID_MANIFEST', error: 'Manifest totalBytes is invalid.' };
    }
    if (manifest.totalBytes > MAX_PEER_PACKET_BYTES) {
      return {
        ok: false,
        code: 'OVERSIZED',
        error: 'Incoming packet exceeds the 5 MB maximum size limit.',
      };
    }
    if (
      !Number.isInteger(manifest.chunkSize) ||
      manifest.chunkSize < MIN_CHUNK_SIZE_BYTES ||
      manifest.chunkSize > MAX_CHUNK_SIZE_BYTES
    ) {
      return { ok: false, code: 'INVALID_MANIFEST', error: 'Manifest chunkSize is invalid.' };
    }
    if (manifest.totalChunks !== Math.ceil(manifest.totalBytes / manifest.chunkSize)) {
      return {
        ok: false,
        code: 'INVALID_MANIFEST',
        error: 'Manifest totalChunks does not match totalBytes and chunkSize.',
      };
    }

    this.manifest = { ...manifest };
    return { ok: true };
  }

  addChunkFrame(buffer: ArrayBuffer): ReassemblerChunkResult {
    if (!this.manifest) {
      return {
        ok: false,
        code: 'NO_ACTIVE_TRANSFER',
        error: 'Received binary chunk without an active transfer manifest.',
      };
    }

    const decoded = decodeBinaryChunkFrame(buffer);
    if (!decoded.ok) {
      return decoded;
    }

    const { frame } = decoded;
    if (frame.transferId !== this.manifest.transferId) {
      return {
        ok: false,
        code: 'TRANSFER_ID_MISMATCH',
        error: 'Chunk transferId does not match the active transfer.',
      };
    }

    if (frame.totalChunks !== this.manifest.totalChunks) {
      return {
        ok: false,
        code: 'TOTAL_CHUNKS_MISMATCH',
        error: 'Chunk totalChunks does not match the transfer manifest.',
      };
    }

    if (frame.sequenceIndex < 0 || frame.sequenceIndex >= this.manifest.totalChunks) {
      return {
        ok: false,
        code: 'OUT_OF_RANGE_SEQUENCE',
        error: `Chunk sequence index ${frame.sequenceIndex} is out of bounds.`,
      };
    }

    if (frame.payload.byteLength < 1 || frame.payload.byteLength > this.manifest.chunkSize) {
      return {
        ok: false,
        code: 'INVALID_CHUNK_SIZE',
        error: `Chunk #${frame.sequenceIndex} has invalid byte length (${frame.payload.byteLength}).`,
      };
    }

    if (this.chunks.has(frame.sequenceIndex)) {
      return {
        ok: false,
        code: 'DUPLICATE_CHUNK',
        error: `Duplicate chunk #${frame.sequenceIndex} received.`,
      };
    }

    const nextTotalBytes = this.receivedBytes + frame.payload.byteLength;
    if (nextTotalBytes > this.manifest.totalBytes || nextTotalBytes > MAX_PEER_PACKET_BYTES) {
      return {
        ok: false,
        code: 'OVERSIZED',
        error: 'Incoming chunks exceed declared packet byte length or 5 MB maximum.',
      };
    }

    if (frame.sequenceIndex < this.highestSequenceSeen) {
      this.outOfOrderCount += 1;
    } else {
      this.highestSequenceSeen = frame.sequenceIndex;
    }

    this.chunks.set(frame.sequenceIndex, frame.payload);
    this.receivedBytes = nextTotalBytes;

    const percentage = Math.min(
      100,
      Math.round((this.receivedBytes / this.manifest.totalBytes) * 100)
    );

    return {
      ok: true,
      progress: {
        transferId: this.manifest.transferId,
        filename: this.manifest.filename,
        packetTitle: this.manifest.packetTitle,
        bytesTransferred: this.receivedBytes,
        totalBytes: this.manifest.totalBytes,
        chunksTransferred: this.chunks.size,
        totalChunks: this.manifest.totalChunks,
        percentage,
        outOfOrderCount: this.outOfOrderCount,
      },
    };
  }

  finalize(completeMsg: PeerTransferCompleteMessage): ReassemblerFinalizeResult {
    if (!this.manifest) {
      return {
        ok: false,
        code: 'NO_ACTIVE_TRANSFER',
        error: 'Received transfer completion message without an active transfer.',
      };
    }

    const manifest = this.manifest;
    if (completeMsg.transferId !== manifest.transferId) {
      return {
        ok: false,
        code: 'TRANSFER_ID_MISMATCH',
        error: 'Completion transferId does not match the active transfer.',
      };
    }

    if (completeMsg.totalChunks !== manifest.totalChunks) {
      return {
        ok: false,
        code: 'TOTAL_CHUNKS_MISMATCH',
        error: 'Completion totalChunks does not match the transfer manifest.',
      };
    }

    if (completeMsg.totalBytes !== manifest.totalBytes) {
      return {
        ok: false,
        code: 'BYTE_LENGTH_MISMATCH',
        error: 'Completion totalBytes does not match the transfer manifest.',
      };
    }

    const missingIndices: number[] = [];
    for (let i = 0; i < manifest.totalChunks; i += 1) {
      if (!this.chunks.has(i)) {
        missingIndices.push(i);
      }
    }

    if (missingIndices.length > 0) {
      this.reset();
      return {
        ok: false,
        code: 'MISSING_CHUNKS',
        missingIndices,
        error: `Transfer incomplete: missing ${missingIndices.length} chunk(s). Incomplete data discarded.`,
      };
    }

    if (this.receivedBytes !== manifest.totalBytes) {
      this.reset();
      return {
        ok: false,
        code: 'BYTE_LENGTH_MISMATCH',
        error: `Expected ${manifest.totalBytes} bytes, received ${this.receivedBytes} bytes.`,
      };
    }

    const assembled = new Uint8Array(manifest.totalBytes);
    let offset = 0;
    for (let i = 0; i < manifest.totalChunks; i += 1) {
      const part = this.chunks.get(i)!;
      assembled.set(part, offset);
      offset += part.byteLength;
    }

    // Release per-chunk memory immediately once assembled
    this.reset();

    if (offset !== manifest.totalBytes) {
      return {
        ok: false,
        code: 'BYTE_LENGTH_MISMATCH',
        error: 'Assembled byte length does not match expected file size.',
      };
    }

    let jsonText: string;
    try {
      jsonText = new TextDecoder('utf-8', { fatal: true }).decode(assembled);
    } catch {
      return {
        ok: false,
        code: 'INVALID_UTF8',
        error: 'Reassembled packet contains invalid UTF-8 bytes.',
      };
    }

    return {
      ok: true,
      transferId: manifest.transferId,
      filename: manifest.filename,
      packetTitle: manifest.packetTitle,
      totalBytes: manifest.totalBytes,
      declaredSha256: manifest.declaredSha256,
      bytes: assembled,
      jsonText,
    };
  }

  reset(): void {
    this.chunks.clear();
    this.manifest = null;
    this.receivedBytes = 0;
    this.highestSequenceSeen = -1;
    this.outOfOrderCount = 0;
  }
}

export interface SendOverChannelOptions {
  transferId?: string;
  filename: string;
  packetTitle: string;
  declaredSha256: string | null;
  chunkSize?: number;
  highWaterBytes?: number;
  lowThresholdBytes?: number;
  backpressureTimeoutMs?: number;
  abortSignal?: AbortSignal;
  onProgress?: (progress: PeerTransferProgress) => void;
}

function waitForBufferLow(
  channel: DataChannelLike,
  lowThresholdBytes: number,
  timeoutMs: number,
  abortSignal?: AbortSignal
): Promise<void> {
  if (channel.readyState !== 'open') {
    return Promise.reject(new Error('Connection closed while waiting to send remaining chunks.'));
  }
  if (abortSignal?.aborted) {
    return Promise.reject(new Error('Transfer cancelled.'));
  }
  if (channel.bufferedAmount <= lowThresholdBytes) {
    return Promise.resolve();
  }

  return new Promise<void>((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      if (settled) return;
      settled = true;
      globalThis.clearTimeout(timer);
      channel.removeEventListener('bufferedamountlow', onLow);
      channel.removeEventListener('close', onClose);
      channel.removeEventListener('error', onError);
      abortSignal?.removeEventListener('abort', onAbort);
    };

    const onLow = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new Error('Peer connection closed during transfer.'));
    };
    const onError = () => {
      cleanup();
      reject(new Error('DataChannel error during transfer.'));
    };
    const onAbort = () => {
      cleanup();
      reject(new Error('Transfer cancelled.'));
    };

    const timer = globalThis.setTimeout(() => {
      cleanup();
      reject(new Error('Transfer timed out while waiting for peer connection buffer to drain.'));
    }, timeoutMs);

    channel.addEventListener('bufferedamountlow', onLow);
    channel.addEventListener('close', onClose);
    channel.addEventListener('error', onError);
    abortSignal?.addEventListener('abort', onAbort);
  });
}

/**
 * Streams a verified packet payload as binary ArrayBuffer chunks over a DataChannel
 * with explicit bufferedAmount backpressure control and lazy per-chunk framing.
 */
export async function sendPacketOverDataChannel(
  channel: DataChannelLike,
  bytes: Uint8Array,
  options: SendOverChannelOptions
): Promise<{ transferId: string; totalBytes: number; totalChunks: number }> {
  const chunkSize = normalizeChunkSize(options.chunkSize);
  const highWaterBytes = options.highWaterBytes ?? BUFFERED_AMOUNT_HIGH_WATER_BYTES;
  const lowThresholdBytes = Math.min(
    options.lowThresholdBytes ?? BUFFERED_AMOUNT_LOW_THRESHOLD_BYTES,
    highWaterBytes
  );
  const backpressureTimeoutMs = options.backpressureTimeoutMs ?? DEFAULT_BACKPRESSURE_TIMEOUT_MS;

  if (bytes.byteLength === 0) {
    throw new Error('Cannot send an empty learning packet.');
  }
  if (bytes.byteLength > MAX_PEER_PACKET_BYTES) {
    throw new Error('Packet exceeds the 5 MB maximum peer transfer limit.');
  }
  if (channel.readyState !== 'open') {
    throw new Error('Peer data channel is not open.');
  }

  const transferId = options.transferId ?? createTransferId('pkt');
  if (!SAFE_ID_PATTERN.test(transferId)) {
    throw new Error('Invalid transferId.');
  }

  const safeFilename =
    options.filename.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120) || 'packet.pathweave.json';
  const safeTitle = options.packetTitle.trim().slice(0, 200) || 'Learning Packet';
  const totalChunks = Math.ceil(bytes.byteLength / chunkSize);

  channel.bufferedAmountLowThreshold = lowThresholdBytes;

  const manifest: PeerTransferManifest = {
    kind: 'manifest',
    protocol: PEER_TRANSFER_PROTOCOL,
    transferId,
    filename: safeFilename,
    packetTitle: safeTitle,
    totalBytes: bytes.byteLength,
    totalChunks,
    chunkSize,
    declaredSha256: options.declaredSha256,
  };

  channel.send(JSON.stringify(manifest));

  let bytesSent = 0;
  for (let seq = 0; seq < totalChunks; seq += 1) {
    if (options.abortSignal?.aborted) {
      throw new Error('Transfer cancelled.');
    }
    if (channel.readyState !== 'open') {
      throw new Error('Peer connection closed mid-transfer.');
    }

    if (channel.bufferedAmount >= highWaterBytes) {
      await waitForBufferLow(channel, lowThresholdBytes, backpressureTimeoutMs, options.abortSignal);
    }

    if (options.abortSignal?.aborted) {
      throw new Error('Transfer cancelled.');
    }
    if (channel.readyState !== 'open') {
      throw new Error('Peer connection closed mid-transfer.');
    }

    const start = seq * chunkSize;
    const end = Math.min(start + chunkSize, bytes.byteLength);
    const frameBuffer = encodeBinaryChunkFrame({
      transferId,
      sequenceIndex: seq,
      totalChunks,
      payload: bytes.subarray(start, end),
    });

    channel.send(frameBuffer);
    bytesSent += end - start;

    options.onProgress?.({
      transferId,
      filename: safeFilename,
      packetTitle: safeTitle,
      bytesTransferred: bytesSent,
      totalBytes: bytes.byteLength,
      chunksTransferred: seq + 1,
      totalChunks,
      percentage: Math.min(100, Math.round((bytesSent / bytes.byteLength) * 100)),
      outOfOrderCount: 0,
    });
  }

  if (channel.bufferedAmount >= highWaterBytes) {
    await waitForBufferLow(channel, lowThresholdBytes, backpressureTimeoutMs, options.abortSignal);
  }

  if (channel.readyState !== 'open') {
    throw new Error('Peer connection closed before transfer completion frame could be sent.');
  }

  const completeMsg: PeerTransferCompleteMessage = {
    kind: 'complete',
    protocol: PEER_TRANSFER_PROTOCOL,
    transferId,
    totalChunks,
    totalBytes: bytes.byteLength,
  };
  channel.send(JSON.stringify(completeMsg));

  return { transferId, totalBytes: bytes.byteLength, totalChunks };
}

function waitForIceGatheringComplete(
  pc: RTCPeerConnection,
  timeoutMs: number
): Promise<{ timedOut: boolean }> {
  if (pc.iceGatheringState === 'complete') {
    return Promise.resolve({ timedOut: false });
  }

  return new Promise<{ timedOut: boolean }>((resolve) => {
    let settled = false;

    const done = (timedOut: boolean) => {
      if (settled) return;
      settled = true;
      globalThis.clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', onStateChange);
      pc.removeEventListener('icecandidate', onCandidate);
      resolve({ timedOut });
    };

    const onStateChange = () => {
      if (pc.iceGatheringState === 'complete') {
        done(false);
      }
    };

    const onCandidate = (event: RTCPeerConnectionIceEvent) => {
      if (event.candidate === null) {
        done(false);
      }
    };

    const timer = globalThis.setTimeout(() => done(true), timeoutMs);
    pc.addEventListener('icegatheringstatechange', onStateChange);
    pc.addEventListener('icecandidate', onCandidate);
  });
}

function createInitialSnapshot(): PeerSessionSnapshot {
  return {
    role: null,
    sessionId: null,
    connectionStatus: 'idle',
    transferStatus: 'idle',
    statusMessage: 'Ready to start a local offline peer transfer.',
    errorMessage: null,
    warnings: [],
    localSignalText: null,
    localCandidateCount: 0,
    hasMdnsOnlyCandidates: false,
    progress: null,
    receivedPreview: null,
    receivedFilename: null,
    remoteAckMessage: null,
  };
}

/**
 * Local-network-only WebRTC DataChannel session (`iceServers: []`, non-trickle ICE).
 * - Strictly zero STUN/TURN servers and zero backend signaling.
 * - Full listener/timer/connection cleanup on reset, error, disconnect, or unmount.
 * - Routes received payloads strictly through Stage 5.4A SHA-256 verification.
 * - Never writes incomplete or unconfirmed packets to IndexedDB.
 */
export class PeerTransferSession {
  private pc: RTCPeerConnection | null = null;
  private channel: RTCDataChannel | null = null;
  private reassembler = new PeerPacketReassembler();
  private sendAbortController: AbortController | null = null;
  private connectTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  private stallTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  private activeSendTransferId: string | null = null;
  private generation = 0;
  private snapshot: PeerSessionSnapshot = createInitialSnapshot();
  private readonly onStateChange: (snapshot: PeerSessionSnapshot) => void;

  constructor(onStateChange: (snapshot: PeerSessionSnapshot) => void) {
    this.onStateChange = onStateChange;
  }

  getSnapshot(): PeerSessionSnapshot {
    return this.snapshot;
  }

  private emit(patch: Partial<PeerSessionSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    this.onStateChange(this.snapshot);
  }

  private clearTimers(): void {
    if (this.connectTimer !== null) {
      globalThis.clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    if (this.stallTimer !== null) {
      globalThis.clearTimeout(this.stallTimer);
      this.stallTimer = null;
    }
  }

  private resetStallTimer(gen: number): void {
    if (this.stallTimer !== null) {
      globalThis.clearTimeout(this.stallTimer);
    }
    this.stallTimer = globalThis.setTimeout(() => {
      if (gen !== this.generation) return;
      if (this.reassembler.hasActiveTransfer) {
        this.reassembler.reset();
        this.emit({
          transferStatus: 'failed',
          statusMessage: 'Transfer stalled and was discarded.',
          errorMessage:
            'No data chunks arrived for 15 seconds. Incomplete data has been discarded. Retry the transfer.',
        });
      }
    }, DEFAULT_TRANSFER_STALL_TIMEOUT_MS);
  }

  private startConnectTimeout(gen: number, timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS): void {
    if (this.connectTimer !== null) {
      globalThis.clearTimeout(this.connectTimer);
    }
    this.connectTimer = globalThis.setTimeout(() => {
      if (gen !== this.generation) return;
      if (this.snapshot.connectionStatus !== 'connected') {
        this.teardownRtcOnly();
        this.emit({
          connectionStatus: 'failed',
          transferStatus:
            this.snapshot.transferStatus === 'sending' || this.snapshot.transferStatus === 'receiving'
              ? 'failed'
              : this.snapshot.transferStatus,
          statusMessage: 'Connection timed out.',
          errorMessage:
            'Could not connect directly over the local network. Ensure both devices are on the same hotspot/Wi-Fi without AP isolation or firewall blocking, or use the File Export/Import tab.',
        });
      }
    }, timeoutMs);
  }

  private teardownRtcOnly(): void {
    this.clearTimers();
    if (this.sendAbortController) {
      this.sendAbortController.abort();
      this.sendAbortController = null;
    }
    this.activeSendTransferId = null;
    this.reassembler.reset();

    if (this.channel) {
      this.channel.onopen = null;
      this.channel.onclose = null;
      this.channel.onerror = null;
      this.channel.onmessage = null;
      try {
        this.channel.close();
      } catch {
        // Ignore already-closed channel errors
      }
      this.channel = null;
    }

    if (this.pc) {
      this.pc.oniceconnectionstatechange = null;
      this.pc.onconnectionstatechange = null;
      this.pc.ondatachannel = null;
      try {
        this.pc.close();
      } catch {
        // Ignore already-closed peer connection errors
      }
      this.pc = null;
    }
  }

  private attachPeerConnectionListeners(pc: RTCPeerConnection, gen: number): void {
    pc.oniceconnectionstatechange = () => {
      if (gen !== this.generation) return;
      const state = pc.iceConnectionState;
      if (state === 'failed') {
        const wasTransferring =
          this.snapshot.transferStatus === 'sending' ||
          this.snapshot.transferStatus === 'receiving' ||
          this.snapshot.transferStatus === 'awaiting_ack';
        this.teardownRtcOnly();
        this.emit({
          connectionStatus: 'failed',
          transferStatus: wasTransferring ? 'failed' : this.snapshot.transferStatus,
          statusMessage: 'Direct local connection failed.',
          errorMessage:
            'WebRTC could not reach the other device on this local network. AP/client isolation, firewall rules, or .local mDNS restrictions may block direct connections. Try a personal phone hotspot (mobile data off) or use the File Export/Import tab.',
        });
      } else if (state === 'disconnected') {
        if (this.reassembler.hasActiveTransfer) {
          this.reassembler.reset();
        }
        if (this.sendAbortController) {
          this.sendAbortController.abort();
          this.sendAbortController = null;
        }
        this.emit({
          connectionStatus: 'disconnected',
          transferStatus:
            this.snapshot.transferStatus === 'sending' ||
            this.snapshot.transferStatus === 'receiving' ||
            this.snapshot.transferStatus === 'awaiting_ack'
              ? 'failed'
              : this.snapshot.transferStatus,
          statusMessage: 'Peer connection interrupted.',
          errorMessage:
            this.snapshot.transferStatus === 'sending' ||
            this.snapshot.transferStatus === 'receiving'
              ? 'Connection lost mid-transfer. Incomplete data was discarded. Reset and retry.'
              : null,
        });
      }
    };

    pc.onconnectionstatechange = () => {
      if (gen !== this.generation) return;
      if (pc.connectionState === 'failed') {
        const wasTransferring =
          this.snapshot.transferStatus === 'sending' ||
          this.snapshot.transferStatus === 'receiving' ||
          this.snapshot.transferStatus === 'awaiting_ack';
        this.teardownRtcOnly();
        this.emit({
          connectionStatus: 'failed',
          transferStatus: wasTransferring ? 'failed' : this.snapshot.transferStatus,
          statusMessage: 'Peer connection failed.',
          errorMessage:
            'Unable to establish a direct peer-to-peer connection on this network. Reset to retry or use File Export/Import.',
        });
      }
    };
  }

  private attachDataChannelListeners(channel: RTCDataChannel, gen: number): void {
    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = BUFFERED_AMOUNT_LOW_THRESHOLD_BYTES;

    channel.onopen = () => {
      if (gen !== this.generation) return;
      if (this.connectTimer !== null) {
        globalThis.clearTimeout(this.connectTimer);
        this.connectTimer = null;
      }
      this.emit({
        connectionStatus: 'connected',
        statusMessage:
          this.snapshot.role === 'sender'
            ? 'Connected locally. Ready to send verified learning packet.'
            : 'Connected locally. Waiting for sender to start packet transfer.',
        errorMessage: null,
      });
    };

    channel.onclose = () => {
      if (gen !== this.generation) return;
      const incompleteReceive = this.reassembler.hasActiveTransfer;
      const activeSend =
        this.snapshot.transferStatus === 'sending' ||
        this.snapshot.transferStatus === 'awaiting_ack';

      this.reassembler.reset();
      if (this.stallTimer !== null) {
        globalThis.clearTimeout(this.stallTimer);
        this.stallTimer = null;
      }
      if (this.sendAbortController) {
        this.sendAbortController.abort();
        this.sendAbortController = null;
      }

      if (incompleteReceive || activeSend) {
        this.emit({
          connectionStatus: 'closed',
          transferStatus: 'failed',
          statusMessage: 'Connection closed before transfer finished.',
          errorMessage:
            'The data channel closed mid-transfer. All incomplete in-memory data was discarded. Reset to retry.',
        });
      } else if (this.snapshot.connectionStatus !== 'failed') {
        this.emit({
          connectionStatus: 'closed',
          statusMessage:
            this.snapshot.transferStatus === 'completed'
              ? 'Transfer complete. Peer connection closed.'
              : 'Peer connection closed.',
        });
      }
    };

    channel.onerror = () => {
      if (gen !== this.generation) return;
      const wasActive =
        this.reassembler.hasActiveTransfer || this.snapshot.transferStatus === 'sending';
      this.reassembler.reset();
      if (wasActive) {
        this.emit({
          transferStatus: 'failed',
          errorMessage: 'Data channel error occurred during transfer. Incomplete data discarded.',
        });
      }
    };

    channel.onmessage = (event: MessageEvent) => {
      if (gen !== this.generation) return;
      void this.handleIncomingMessage(event.data, gen);
    };
  }

  private safeSendControl(msg: PeerControlMessage): void {
    if (this.channel && this.channel.readyState === 'open') {
      try {
        this.channel.send(JSON.stringify(msg));
      } catch {
        // Ignore send errors while tearing down
      }
    }
  }

  private async handleIncomingMessage(data: unknown, gen: number): Promise<void> {
    if (gen !== this.generation) return;

    if (typeof data === 'string') {
      const parsed = parseControlMessage(data);
      if (!parsed.ok) {
        this.reassembler.reset();
        this.emit({
          transferStatus: 'failed',
          statusMessage: 'Rejected invalid peer message.',
          errorMessage: parsed.error,
        });
        return;
      }

      const msg = parsed.message;

      if (msg.kind === 'manifest') {
        if (this.snapshot.role !== 'receiver') {
          return;
        }
        const started = this.reassembler.begin(msg);
        if (!started.ok) {
          this.safeSendControl({
            kind: 'ack',
            protocol: PEER_TRANSFER_PROTOCOL,
            transferId: msg.transferId,
            status: 'rejected',
            message: started.error,
          });
          this.emit({
            transferStatus: 'failed',
            statusMessage: 'Incoming packet rejected.',
            errorMessage: started.error,
          });
          return;
        }

        this.resetStallTimer(gen);
        this.emit({
          transferStatus: 'receiving',
          statusMessage: `Receiving "${msg.packetTitle}"…`,
          errorMessage: null,
          receivedPreview: null,
          receivedFilename: msg.filename,
          progress: {
            transferId: msg.transferId,
            filename: msg.filename,
            packetTitle: msg.packetTitle,
            bytesTransferred: 0,
            totalBytes: msg.totalBytes,
            chunksTransferred: 0,
            totalChunks: msg.totalChunks,
            percentage: 0,
            outOfOrderCount: 0,
          },
        });
        return;
      }

      if (msg.kind === 'complete') {
        if (this.snapshot.role !== 'receiver') {
          return;
        }
        if (this.stallTimer !== null) {
          globalThis.clearTimeout(this.stallTimer);
          this.stallTimer = null;
        }

        const assembled = this.reassembler.finalize(msg);
        if (!assembled.ok) {
          this.safeSendControl({
            kind: 'ack',
            protocol: PEER_TRANSFER_PROTOCOL,
            transferId: msg.transferId,
            status: 'rejected',
            message: assembled.error,
          });
          this.emit({
            transferStatus: 'failed',
            statusMessage: 'Packet assembly failed.',
            errorMessage: assembled.error,
          });
          return;
        }

        this.emit({
          transferStatus: 'verifying',
          statusMessage: 'All chunks received. Verifying SHA-256 integrity…',
          errorMessage: null,
        });

        // Reuse Stage 5.4A verification & conflict inspection pipeline directly
        const inspection = await packetService.inspectPacketJson(assembled.jsonText);
        if (gen !== this.generation) return;

        if (!inspection.ok) {
          this.safeSendControl({
            kind: 'ack',
            protocol: PEER_TRANSFER_PROTOCOL,
            transferId: assembled.transferId,
            status: 'rejected',
            message: inspection.error,
          });
          this.emit({
            transferStatus: 'failed',
            statusMessage: 'Packet failed integrity verification.',
            errorMessage: inspection.error,
            receivedPreview: null,
          });
          return;
        }

        // Cross-check manifest declaredSha256 against Stage 5.4A computed digest when provided
        if (
          assembled.declaredSha256 &&
          !constantTimeHexEqual(assembled.declaredSha256, inspection.preview.bundle.computedSha256)
        ) {
          const mismatchMsg =
            'Manifest SHA-256 does not match the verified packet digest. Packet rejected.';
          this.safeSendControl({
            kind: 'ack',
            protocol: PEER_TRANSFER_PROTOCOL,
            transferId: assembled.transferId,
            status: 'rejected',
            message: mismatchMsg,
          });
          this.emit({
            transferStatus: 'failed',
            statusMessage: 'Packet failed integrity verification.',
            errorMessage: mismatchMsg,
            receivedPreview: null,
          });
          return;
        }

        this.safeSendControl({
          kind: 'ack',
          protocol: PEER_TRANSFER_PROTOCOL,
          transferId: assembled.transferId,
          status: 'received_verified',
          message: 'Packet received and SHA-256 verified. Awaiting user import confirmation.',
        });

        this.emit({
          transferStatus: 'completed',
          statusMessage:
            'Packet received and verified. Review the preview below and confirm to import.',
          errorMessage: null,
          receivedPreview: inspection.preview,
          receivedFilename: assembled.filename,
        });
        return;
      }

      if (msg.kind === 'ack') {
        if (this.snapshot.role !== 'sender') {
          return;
        }
        if (this.activeSendTransferId && msg.transferId !== this.activeSendTransferId) {
          return;
        }
        this.activeSendTransferId = null;
        if (msg.status === 'received_verified') {
          this.emit({
            transferStatus: 'completed',
            statusMessage: 'Packet delivered and SHA-256 verified by receiver.',
            remoteAckMessage:
              msg.message ?? 'Receiver confirmed packet integrity (SHA-256 matched).',
            errorMessage: null,
          });
        } else {
          this.emit({
            transferStatus: 'failed',
            statusMessage: 'Receiver rejected the packet.',
            errorMessage: msg.message ?? 'Receiver rejected the packet during verification.',
          });
        }
        return;
      }

      if (msg.kind === 'abort') {
        this.reassembler.reset();
        if (this.stallTimer !== null) {
          globalThis.clearTimeout(this.stallTimer);
          this.stallTimer = null;
        }
        if (this.sendAbortController) {
          this.sendAbortController.abort();
          this.sendAbortController = null;
        }
        this.emit({
          transferStatus: 'cancelled',
          statusMessage: 'Transfer cancelled by peer.',
          errorMessage: msg.reason,
        });
      }
      return;
    }

    // Binary chunk data (ArrayBuffer or Blob fallback)
    if (this.snapshot.role !== 'receiver') {
      return;
    }

    let arrayBuffer: ArrayBuffer;
    if (data instanceof ArrayBuffer) {
      arrayBuffer = data;
    } else if (typeof Blob !== 'undefined' && data instanceof Blob) {
      arrayBuffer = await data.arrayBuffer();
      if (gen !== this.generation) return;
    } else {
      this.reassembler.reset();
      this.emit({
        transferStatus: 'failed',
        errorMessage: 'Received unsupported frame type on data channel.',
      });
      return;
    }

    const res = this.reassembler.addChunkFrame(arrayBuffer);
    if (!res.ok) {
      const tid = this.reassembler.activeTransferId ?? createTransferId('err');
      this.reassembler.reset();
      if (this.stallTimer !== null) {
        globalThis.clearTimeout(this.stallTimer);
        this.stallTimer = null;
      }
      this.safeSendControl({
        kind: 'ack',
        protocol: PEER_TRANSFER_PROTOCOL,
        transferId: tid,
        status: 'rejected',
        message: res.error,
      });
      this.emit({
        transferStatus: 'failed',
        statusMessage: 'Transfer aborted due to invalid chunk.',
        errorMessage: res.error,
      });
      return;
    }

    this.resetStallTimer(gen);
    this.emit({
      progress: res.progress,
      statusMessage: `Receiving "${res.progress.packetTitle}" (${res.progress.percentage}%)…`,
    });
  }

  /**
   * Sender Step 1: Creates RTCPeerConnection({ iceServers: [] }), opens DataChannel,
   * gathers all local non-trickle ICE candidates, and emits a copyable Offer string.
   */
  async createOffer(iceGatherTimeoutMs = DEFAULT_ICE_GATHER_TIMEOUT_MS): Promise<string> {
    if (!isWebRtcSupported()) {
      const msg = 'WebRTC (RTCPeerConnection) is not supported in this browser.';
      this.emit({ connectionStatus: 'failed', errorMessage: msg, statusMessage: msg });
      throw new Error(msg);
    }

    this.teardownRtcOnly();
    const gen = ++this.generation;
    const sessionId = createTransferId('pw');

    this.emit({
      ...createInitialSnapshot(),
      role: 'sender',
      sessionId,
      connectionStatus: 'gathering_offer',
      statusMessage: 'Gathering local network candidates (no internet/STUN used)…',
    });

    const pc = new RTCPeerConnection({ iceServers: [] });
    this.pc = pc;
    this.attachPeerConnectionListeners(pc, gen);

    const channel = pc.createDataChannel(DATA_CHANNEL_LABEL, { ordered: true });
    this.channel = channel;
    this.attachDataChannelListeners(channel, gen);

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    const { timedOut } = await waitForIceGatheringComplete(pc, iceGatherTimeoutMs);

    if (gen !== this.generation || !pc.localDescription?.sdp) {
      throw new Error('Offer creation was cancelled.');
    }

    const sdp = pc.localDescription.sdp;
    const stats = inspectSdpCandidates(sdp);
    const warnings: string[] = [];
    if (timedOut && stats.candidateCount > 0) {
      warnings.push('ICE gathering timed out after finding local candidates; proceeding with gathered addresses.');
    }
    if (stats.candidateCount === 0) {
      warnings.push(
        'No local ICE network candidates were gathered. Verify Wi-Fi or hotspot is active on this device.'
      );
    } else if (stats.hasMdnsOnlyCandidates) {
      warnings.push(
        'Browser emitted only obfuscated .local (mDNS) host addresses. Some hotspots/routers block .local resolution; if connection fails, use File Export/Import.'
      );
    }

    const signalPayload: PeerSignalPayload = {
      schema: PEER_SIGNAL_SCHEMA,
      type: 'offer',
      sessionId,
      createdAt: new Date().toISOString(),
      sdp,
      candidateCount: stats.candidateCount,
    };

    const signalText = serializeSignalPayload(signalPayload);
    this.emit({
      connectionStatus: 'awaiting_answer',
      statusMessage:
        'Offer ready. Copy or export this Offer text and share it with the receiving device.',
      localSignalText: signalText,
      localCandidateCount: stats.candidateCount,
      hasMdnsOnlyCandidates: stats.hasMdnsOnlyCandidates,
      warnings,
      errorMessage: null,
    });

    return signalText;
  }

  /**
   * Receiver Step 1: Validates sender Offer and sets remote description (`iceServers: []`).
   */
  async applyOffer(offerText: string): Promise<void> {
    if (!isWebRtcSupported()) {
      const msg = 'WebRTC (RTCPeerConnection) is not supported in this browser.';
      this.emit({ connectionStatus: 'failed', errorMessage: msg, statusMessage: msg });
      throw new Error(msg);
    }

    const validation = parseAndValidateSignalPayload(offerText, 'offer');
    if (!validation.ok) {
      this.emit({ errorMessage: validation.error });
      throw new Error(validation.error);
    }

    this.teardownRtcOnly();
    const gen = ++this.generation;
    const { signal: remoteOffer } = validation;

    this.emit({
      ...createInitialSnapshot(),
      role: 'receiver',
      sessionId: remoteOffer.sessionId,
      connectionStatus: 'connecting',
      statusMessage: 'Applying sender Offer…',
      warnings: [...validation.warnings],
      hasMdnsOnlyCandidates: validation.hasMdnsOnlyCandidates,
    });

    const pc = new RTCPeerConnection({ iceServers: [] });
    this.pc = pc;
    this.attachPeerConnectionListeners(pc, gen);

    pc.ondatachannel = (event: RTCDataChannelEvent) => {
      if (gen !== this.generation) return;
      this.channel = event.channel;
      this.attachDataChannelListeners(event.channel, gen);
    };

    try {
      await pc.setRemoteDescription({ type: 'offer', sdp: remoteOffer.sdp });
      if (gen !== this.generation) {
        throw new Error('Offer application was cancelled.');
      }
      this.emit({
        connectionStatus: 'offer_applied',
        statusMessage: 'Offer applied. Click "Create Answer" to gather local network candidates.',
        errorMessage: null,
      });
    } catch (error) {
      if (gen === this.generation) {
        this.teardownRtcOnly();
        const message =
          error instanceof Error ? error.message : 'Failed to apply sender Offer SDP.';
        this.emit({
          connectionStatus: 'failed',
          statusMessage: 'Offer rejected or failed.',
          errorMessage: message,
        });
      }
      throw error;
    }
  }

  /**
   * Receiver Step 2: Generates local SDP Answer and waits for non-trickle ICE gathering.
   */
  async createAnswer(iceGatherTimeoutMs = DEFAULT_ICE_GATHER_TIMEOUT_MS): Promise<string> {
    if (
      !this.pc ||
      this.snapshot.role !== 'receiver' ||
      !this.snapshot.sessionId ||
      this.snapshot.connectionStatus !== 'offer_applied'
    ) {
      const msg = 'Apply a valid Offer before creating an Answer.';
      this.emit({ errorMessage: msg });
      throw new Error(msg);
    }

    const gen = this.generation;
    const pc = this.pc;
    const sessionId = this.snapshot.sessionId;
    const priorWarnings = [...this.snapshot.warnings];
    const priorMdnsOnly = this.snapshot.hasMdnsOnlyCandidates;

    this.emit({
      connectionStatus: 'gathering_answer',
      statusMessage: 'Gathering local network candidates for Answer (no internet/STUN used)…',
      errorMessage: null,
    });

    try {
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      const { timedOut } = await waitForIceGatheringComplete(pc, iceGatherTimeoutMs);

      if (gen !== this.generation || !pc.localDescription?.sdp) {
        throw new Error('Answer creation was cancelled.');
      }

      const sdp = pc.localDescription.sdp;
      const stats = inspectSdpCandidates(sdp);
      const warnings = [...priorWarnings];
      if (timedOut && stats.candidateCount > 0) {
        warnings.push(
          'ICE gathering timed out after finding local candidates; proceeding with gathered addresses.'
        );
      }
      if (stats.candidateCount === 0) {
        warnings.push(
          'No local ICE network candidates were gathered on this device. Verify Wi-Fi or hotspot is active.'
        );
      } else if (stats.hasMdnsOnlyCandidates && !priorMdnsOnly) {
        warnings.push(
          'This browser emitted only obfuscated .local (mDNS) host addresses. If connection fails, use File Export/Import.'
        );
      }

      const answerPayload: PeerSignalPayload = {
        schema: PEER_SIGNAL_SCHEMA,
        type: 'answer',
        sessionId,
        createdAt: new Date().toISOString(),
        sdp,
        candidateCount: stats.candidateCount,
      };
      const answerText = serializeSignalPayload(answerPayload);

      this.emit({
        connectionStatus: 'connecting',
        statusMessage:
          'Answer ready. Copy and share this Answer back to the sender to open the connection.',
        localSignalText: answerText,
        localCandidateCount: stats.candidateCount,
        hasMdnsOnlyCandidates: stats.hasMdnsOnlyCandidates,
        warnings,
        errorMessage: null,
      });

      this.startConnectTimeout(gen);
      return answerText;
    } catch (error) {
      if (gen === this.generation) {
        this.teardownRtcOnly();
        const message =
          error instanceof Error ? error.message : 'Failed to create WebRTC Answer.';
        this.emit({
          connectionStatus: 'failed',
          statusMessage: 'Could not create Answer.',
          errorMessage: message,
        });
      }
      throw error;
    }
  }

  /**
   * Receiver convenience helper combining applyOffer + createAnswer.
   */
  async applyOfferAndCreateAnswer(
    offerText: string,
    iceGatherTimeoutMs = DEFAULT_ICE_GATHER_TIMEOUT_MS
  ): Promise<string> {
    await this.applyOffer(offerText);
    return this.createAnswer(iceGatherTimeoutMs);
  }

  /**
   * Sender Step 2: Validates receiver Answer (matching sessionId) and applies remote description.
   */
  async applyAnswer(answerText: string): Promise<void> {
    if (!this.pc || this.snapshot.role !== 'sender' || !this.snapshot.sessionId) {
      const msg = 'Create an Offer before applying an Answer.';
      this.emit({ errorMessage: msg });
      throw new Error(msg);
    }

    const validation = parseAndValidateSignalPayload(
      answerText,
      'answer',
      this.snapshot.sessionId
    );
    if (!validation.ok) {
      this.emit({ errorMessage: validation.error });
      throw new Error(validation.error);
    }

    const gen = this.generation;
    const mergedWarnings = Array.from(new Set([...this.snapshot.warnings, ...validation.warnings]));

    this.emit({
      connectionStatus: 'connecting',
      statusMessage: 'Answer applied. Establishing direct local WebRTC connection…',
      warnings: mergedWarnings,
      errorMessage: null,
    });

    try {
      await this.pc.setRemoteDescription({ type: 'answer', sdp: validation.signal.sdp });
      this.startConnectTimeout(gen);
    } catch (error) {
      if (gen === this.generation) {
        const message =
          error instanceof Error ? error.message : 'Failed to apply remote Answer SDP.';
        this.emit({
          connectionStatus: 'failed',
          statusMessage: 'Could not apply Answer.',
          errorMessage: message,
        });
      }
      throw error;
    }
  }

  /**
   * Sender Step 3: Builds a verified Stage 5.4A v2 packet (SHA-256 hashed, zero private data)
   * and streams it as 16 KB binary ArrayBuffer chunks with backpressure control.
   */
  async sendVerifiedLearningPacket(
    packet: LearningPacket,
    allLessons: Lesson[],
    allQuizzes: Quiz[],
    allQuestions: StoredQuizQuestion[],
    options?: { senderLabel?: string; chunkSize?: number }
  ): Promise<void> {
    if (!this.channel || this.channel.readyState !== 'open') {
      const msg = 'Connect to the receiving device before sending a packet.';
      this.emit({ errorMessage: msg });
      throw new Error(msg);
    }

    const gen = this.generation;
    this.emit({
      transferStatus: 'preparing',
      statusMessage: `Building & hashing "${packet.title}" with SHA-256…`,
      errorMessage: null,
      remoteAckMessage: null,
      progress: null,
    });

    try {
      const bundle = await packetService.buildVerifiedPacketV2(
        packet,
        allLessons,
        allQuizzes,
        allQuestions,
        {
          senderLabel: options?.senderLabel,
          includeAdaptiveQuestions: true,
        }
      );
      if (gen !== this.generation) return;

      const jsonText = packetService.serializeVerifiedPacketV2(bundle);
      const bytes = textEncoder.encode(jsonText);
      const safeBase = packet.id.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'learning-packet';
      const filename = `${safeBase}.pathweave.json`;

      const abortController = new AbortController();
      this.sendAbortController = abortController;
      const transferId = createTransferId('pkt');
      this.activeSendTransferId = transferId;

      this.emit({
        transferStatus: 'sending',
        statusMessage: `Sending "${packet.title}"…`,
      });

      await sendPacketOverDataChannel(this.channel as unknown as DataChannelLike, bytes, {
        transferId,
        filename,
        packetTitle: bundle.payload.packet.title,
        declaredSha256: bundle.integrity.digest,
        chunkSize: options?.chunkSize ?? DEFAULT_CHUNK_SIZE_BYTES,
        abortSignal: abortController.signal,
        onProgress: (progress) => {
          if (gen !== this.generation) return;
          this.emit({
            progress,
            statusMessage: `Sending "${progress.packetTitle}" (${progress.percentage}%)…`,
          });
        },
      });

      if (gen !== this.generation) return;
      this.sendAbortController = null;
      this.emit({
        transferStatus: 'awaiting_ack',
        statusMessage: 'All chunks sent. Waiting for receiver SHA-256 verification…',
      });
    } catch (error) {
      if (gen !== this.generation) return;
      this.sendAbortController = null;
      this.activeSendTransferId = null;
      const message =
        error instanceof Error ? error.message : 'Failed to transfer learning packet.';
      this.emit({
        transferStatus: 'failed',
        statusMessage: 'Packet transfer failed.',
        errorMessage: message,
      });
      throw error;
    }
  }

  cancelActiveTransfer(reason = 'Transfer cancelled by user.'): void {
    const activeId = this.activeSendTransferId ?? this.reassembler.activeTransferId;
    if (this.sendAbortController) {
      this.sendAbortController.abort();
      this.sendAbortController = null;
    }
    this.activeSendTransferId = null;
    this.reassembler.reset();
    if (this.stallTimer !== null) {
      globalThis.clearTimeout(this.stallTimer);
      this.stallTimer = null;
    }
    if (activeId) {
      this.safeSendControl({
        kind: 'abort',
        protocol: PEER_TRANSFER_PROTOCOL,
        transferId: activeId,
        reason,
      });
    }
    this.emit({
      transferStatus: 'cancelled',
      statusMessage: 'Transfer cancelled. Incomplete data discarded.',
      errorMessage: null,
      progress: null,
    });
  }

  reset(): void {
    this.generation += 1;
    this.teardownRtcOnly();
    this.snapshot = createInitialSnapshot();
    this.onStateChange(this.snapshot);
  }

  dispose(): void {
    this.generation += 1;
    this.teardownRtcOnly();
  }
}
