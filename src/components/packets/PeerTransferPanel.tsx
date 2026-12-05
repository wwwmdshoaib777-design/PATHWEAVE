import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  Download,
  FileUp,
  Info,
  Radio,
  RotateCcw,
  Send,
  ShieldAlert,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import { usePathweave } from '../../context/PathweaveContext';
import { formatShortFingerprint } from '../../modules/packets/packetCrypto';
import { PacketConflictPolicy, PacketImportResult } from '../../modules/packets/packetService';
import {
  isWebRtcSupported,
  MAX_SIGNAL_TEXT_BYTES,
  PeerRole,
  PeerSessionSnapshot,
  PeerTransferSession,
} from '../../modules/packets/peerTransferService';

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(2)} MB`;
}

function downloadTextFile(filename: string, text: string): void {
  const blob = new Blob([text], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
}

const CONNECTION_STATUS_LABELS: Record<PeerSessionSnapshot['connectionStatus'], string> = {
  idle: 'Idle',
  gathering_offer: 'Gathering local candidates…',
  awaiting_answer: 'Offer ready · Waiting for Answer',
  offer_applied: 'Offer applied · Ready to create Answer',
  gathering_answer: 'Gathering local candidates…',
  connecting: 'Connecting locally…',
  connected: 'Connected (Direct Local P2P)',
  disconnected: 'Disconnected',
  failed: 'Connection failed',
  closed: 'Closed',
};

export const PeerTransferPanel: React.FC = () => {
  const {
    profile,
    lessons,
    quizzes,
    allQuestions,
    learningPackets,
    importVerifiedPacket,
  } = usePathweave();

  const sessionRef = useRef<PeerTransferSession | null>(null);
  const [selectedRole, setSelectedRole] = useState<PeerRole>('sender');
  const [selectedPacketId, setSelectedPacketId] = useState<string>(
    () => learningPackets[0]?.id ?? ''
  );
  const [remoteInputText, setRemoteInputText] = useState('');
  const [copiedSignal, setCopiedSignal] = useState(false);
  const [confirmOverwrite, setConfirmOverwrite] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState<PacketImportResult | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);

  const [snapshot, setSnapshot] = useState<PeerSessionSnapshot>(() => ({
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
  }));

  useEffect(() => {
    const session = new PeerTransferSession((next) => {
      setSnapshot(next);
    });
    sessionRef.current = session;
    setSnapshot(session.getSnapshot());
    return () => {
      session.dispose();
      sessionRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!selectedPacketId && learningPackets.length > 0) {
      setSelectedPacketId(learningPackets[0].id);
    }
  }, [learningPackets, selectedPacketId]);

  const handleReset = (nextRole?: PeerRole) => {
    sessionRef.current?.reset();
    setRemoteInputText('');
    setCopiedSignal(false);
    setConfirmOverwrite(false);
    setImportResult(null);
    setLocalError(null);
    if (nextRole) {
      setSelectedRole(nextRole);
    }
  };

  const handleCopySignal = async () => {
    if (!snapshot.localSignalText) return;
    try {
      await navigator.clipboard.writeText(snapshot.localSignalText);
      setCopiedSignal(true);
      window.setTimeout(() => setCopiedSignal(false), 2000);
    } catch {
      setLocalError('Clipboard access was blocked. Select the text box and copy manually.');
    }
  };

  const handleLoadSignalFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (file.size > MAX_SIGNAL_TEXT_BYTES) {
      setLocalError(
        `Signaling file exceeds ${Math.round(MAX_SIGNAL_TEXT_BYTES / 1024)} KB maximum size.`
      );
      return;
    }
    try {
      const text = await file.text();
      setRemoteInputText(text.trim());
      setLocalError(null);
    } catch {
      setLocalError('Could not read the selected signaling file.');
    }
  };

  const handleCreateOffer = async () => {
    setLocalError(null);
    setCopiedSignal(false);
    setRemoteInputText('');
    try {
      await sessionRef.current?.createOffer();
    } catch {
      // Snapshot errorMessage already captures details
    }
  };

  const handleApplyAnswer = async () => {
    setLocalError(null);
    try {
      await sessionRef.current?.applyAnswer(remoteInputText);
    } catch {
      // Snapshot errorMessage already captures details
    }
  };

  const handleApplyOffer = async () => {
    setLocalError(null);
    setConfirmOverwrite(false);
    setImportResult(null);
    try {
      await sessionRef.current?.applyOffer(remoteInputText);
    } catch {
      // Snapshot errorMessage already captures details
    }
  };

  const handleCreateAnswer = async () => {
    setLocalError(null);
    setCopiedSignal(false);
    try {
      await sessionRef.current?.createAnswer();
    } catch {
      // Snapshot errorMessage already captures details
    }
  };

  const handleSendPacket = async () => {
    const packet = learningPackets.find((p) => p.id === selectedPacketId);
    if (!packet) {
      setLocalError('Please select a learning packet to send.');
      return;
    }
    setLocalError(null);
    try {
      await sessionRef.current?.sendVerifiedLearningPacket(
        packet,
        lessons,
        quizzes,
        allQuestions,
        { senderLabel: profile.name }
      );
    } catch {
      // Snapshot errorMessage already captures details
    }
  };

  const handleImportReceived = async (policy: PacketConflictPolicy) => {
    const preview = snapshot.receivedPreview;
    if (!preview || importing) return;
    setImporting(true);
    setLocalError(null);
    try {
      const result = await importVerifiedPacket(preview, {
        conflictPolicy: policy,
        receivedVia: 'p2p_webrtc',
      });
      setImportResult(result);
    } catch (err) {
      setLocalError(
        err instanceof Error ? err.message : 'Failed to save received learning packet.'
      );
    } finally {
      setImporting(false);
    }
  };

  const supported = isWebRtcSupported();
  const displayError = localError ?? snapshot.errorMessage;
  const isConnected = snapshot.connectionStatus === 'connected';
  const isBusyTransfer =
    snapshot.transferStatus === 'preparing' ||
    snapshot.transferStatus === 'sending' ||
    snapshot.transferStatus === 'awaiting_ack' ||
    snapshot.transferStatus === 'receiving' ||
    snapshot.transferStatus === 'verifying';

  const preview = snapshot.receivedPreview;
  const conflicts = preview?.conflicts;
  const totalConflicts = conflicts
    ? conflicts.conflictingLessons.length +
      conflicts.conflictingQuizzes.length +
      conflicts.conflictingQuestions.length
    : 0;
  const totalNewItems = conflicts
    ? conflicts.newLessonIds.length +
      conflicts.newQuizIds.length +
      conflicts.newQuestionIds.length
    : 0;

  const statusTone =
    snapshot.connectionStatus === 'connected'
      ? 'border-teal-200 bg-teal-50 text-teal-900'
      : snapshot.connectionStatus === 'failed' || snapshot.connectionStatus === 'disconnected'
        ? 'border-red-200 bg-red-50 text-red-900'
        : 'border-slate-200 bg-slate-50 text-slate-800';

  if (!supported) {
    return (
      <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-xs text-amber-950 flex items-start gap-2.5">
        <AlertTriangle className="h-4 w-4 text-amber-700 shrink-0 mt-0.5" aria-hidden="true" />
        <div>
          <div className="font-semibold">WebRTC Unavailable</div>
          <p className="mt-1 leading-relaxed">
            This browser does not support <span className="font-mono">RTCPeerConnection</span>. Use
            the Import or Export file tabs to exchange verified{' '}
            <span className="font-mono">.pathweave.json</span> packets offline.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Honest Local-Network Boundary Notice */}
      <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs text-slate-700 flex items-start gap-2">
        <Info className="h-4 w-4 text-teal-700 shrink-0 mt-0.5" aria-hidden="true" />
        <p className="leading-relaxed">
          <span className="font-semibold text-slate-900">Local-network WebRTC only (no internet or server):</span>{' '}
          Connect both devices to the same phone hotspot (mobile data off) or local Wi-Fi router,
          then copy/paste the Offer and Answer below. Router client isolation, firewalls, or browser{' '}
          <span className="font-mono">.local</span> restrictions may block direct connections on
          some networks—use the file tabs as backup. Interrupted transfers are discarded and must be
          retried from the start.
        </p>
      </div>

      {/* Role Switcher */}
      <div className="grid grid-cols-2 gap-2">
        <button
          type="button"
          onClick={() => handleReset('sender')}
          className={`min-h-[40px] rounded-lg border px-3 py-2 text-xs font-semibold transition-colors ${
            selectedRole === 'sender'
              ? 'border-teal-700 bg-teal-50 text-teal-900'
              : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
          }`}
        >
          Send Learning Packet
        </button>
        <button
          type="button"
          onClick={() => handleReset('receiver')}
          className={`min-h-[40px] rounded-lg border px-3 py-2 text-xs font-semibold transition-colors ${
            selectedRole === 'receiver'
              ? 'border-teal-700 bg-teal-50 text-teal-900'
              : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
          }`}
        >
          Receive Learning Packet
        </button>
      </div>

      {/* Live Connection Status Bar */}
      <div className={`rounded-lg border px-3.5 py-2.5 text-xs flex items-center justify-between gap-3 ${statusTone}`}>
        <div className="flex items-start gap-2 min-w-0">
          <Radio className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
          <div className="min-w-0">
            <div className="font-semibold">
              {CONNECTION_STATUS_LABELS[snapshot.connectionStatus]}
              {snapshot.sessionId ? (
                <span className="ml-2 font-mono text-[11px] font-normal opacity-75">
                  #{snapshot.sessionId.slice(0, 10)}
                </span>
              ) : null}
            </div>
            <p className="mt-0.5 opacity-90">{snapshot.statusMessage}</p>
          </div>
        </div>
        {snapshot.connectionStatus !== 'idle' && (
          <button
            type="button"
            onClick={() => handleReset()}
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-current/20 bg-white/70 px-2.5 py-1 text-[11px] font-semibold hover:bg-white"
          >
            <RotateCcw className="h-3 w-3" aria-hidden="true" />
            Reset
          </button>
        )}
      </div>

      {/* Warnings (e.g. mDNS-only candidates) */}
      {snapshot.warnings.length > 0 && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950 space-y-1">
          {snapshot.warnings.map((warning, idx) => (
            <div key={idx} className="flex items-start gap-2">
              <AlertTriangle className="h-3.5 w-3.5 text-amber-700 shrink-0 mt-0.5" aria-hidden="true" />
              <span>{warning}</span>
            </div>
          ))}
        </div>
      )}

      {/* Error Display */}
      {displayError && (
        <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-900 flex items-start gap-2">
          <ShieldAlert className="h-4 w-4 text-red-700 shrink-0 mt-0.5" aria-hidden="true" />
          <div className="min-w-0">
            <div className="font-semibold">Transfer / Connection Notice</div>
            <p className="mt-0.5 leading-relaxed">{displayError}</p>
          </div>
        </div>
      )}

      {/* SENDER FLOW */}
      {selectedRole === 'sender' && (
        <div className="space-y-4">
          {/* Step 1: Packet selection + Create Offer */}
          <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-3">
            <div className="text-xs font-semibold text-slate-900">
              Step 1 · Select Packet &amp; Create Offer
            </div>
            <div className="flex flex-col gap-2 sm:flex-row">
              <select
                value={selectedPacketId}
                onChange={(e) => setSelectedPacketId(e.target.value)}
                disabled={isBusyTransfer}
                aria-label="Select learning packet to send"
                className="flex-1 min-h-[38px] rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-teal-600 focus:outline-none"
              >
                {learningPackets.map((pkt) => (
                  <option key={pkt.id} value={pkt.id}>
                    {pkt.title} ({pkt.lessonIds.length} lessons · v{pkt.version})
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={
                  snapshot.connectionStatus === 'gathering_offer' ||
                  isBusyTransfer ||
                  learningPackets.length === 0
                }
                onClick={() => void handleCreateOffer()}
                className="min-h-[38px] shrink-0 rounded-lg bg-teal-700 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-teal-800 disabled:opacity-50"
              >
                {snapshot.connectionStatus === 'gathering_offer'
                  ? 'Gathering…'
                  : snapshot.localSignalText
                    ? 'Regenerate Offer'
                    : 'Create Offer'}
              </button>
            </div>

            {snapshot.localSignalText && (
              <div className="space-y-2 pt-1">
                <div className="flex items-center justify-between text-[11px] text-slate-600">
                  <span>
                    Offer text ({snapshot.localCandidateCount} local ICE candidate(s))
                  </span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => void handleCopySignal()}
                      className="inline-flex items-center gap-1 rounded border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-100"
                    >
                      {copiedSignal ? (
                        <>
                          <Check className="h-3 w-3 text-teal-700" aria-hidden="true" />
                          Copied
                        </>
                      ) : (
                        <>
                          <Copy className="h-3 w-3" aria-hidden="true" />
                          Copy Offer
                        </>
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        downloadTextFile(
                          `pathweave-offer-${snapshot.sessionId ?? 'session'}.json`,
                          snapshot.localSignalText!
                        )
                      }
                      className="inline-flex items-center gap-1 rounded border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-100"
                    >
                      <Download className="h-3 w-3" aria-hidden="true" />
                      Export
                    </button>
                  </div>
                </div>
                <textarea
                  readOnly
                  rows={3}
                  value={snapshot.localSignalText}
                  aria-label="Generated WebRTC offer text"
                  onFocus={(e) => e.currentTarget.select()}
                  className="w-full rounded-lg border border-slate-200 bg-slate-50 p-2 font-mono text-[11px] text-slate-700"
                />
              </div>
            )}
          </div>

          {/* Step 2: Apply Answer */}
          {snapshot.localSignalText && !isConnected && (
            <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="text-xs font-semibold text-slate-900">
                  Step 2 · Paste Receiver&apos;s Answer &amp; Connect
                </div>
                <label className="inline-flex cursor-pointer items-center gap-1 text-[11px] font-semibold text-teal-700 hover:text-teal-800">
                  <FileUp className="h-3 w-3" aria-hidden="true" />
                  Load file
                  <input
                    type="file"
                    accept=".json,.txt,application/json,text/plain"
                    onChange={handleLoadSignalFile}
                    className="sr-only"
                  />
                </label>
              </div>
              <textarea
                rows={3}
                value={remoteInputText}
                onChange={(e) => setRemoteInputText(e.target.value)}
                placeholder="Paste the Answer JSON text from the receiving device here…"
                aria-label="Paste receiver answer text"
                className="w-full rounded-lg border border-slate-300 bg-white p-2 font-mono text-[11px] text-slate-800 focus:border-teal-600 focus:outline-none"
              />
              <button
                type="button"
                disabled={!remoteInputText.trim() || snapshot.connectionStatus === 'connecting'}
                onClick={() => void handleApplyAnswer()}
                className="min-h-[38px] rounded-lg bg-teal-700 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-teal-800 disabled:opacity-50"
              >
                {snapshot.connectionStatus === 'connecting' ? 'Connecting…' : 'Apply Answer'}
              </button>
            </div>
          )}

          {/* Step 3: Send button once connected */}
          {isConnected && (
            <div className="rounded-xl border border-teal-200 bg-teal-50/60 p-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="text-xs text-teal-950">
                <div className="font-semibold">Step 3 · Send Verified Packet</div>
                <p className="mt-0.5">
                  Streams binary 16 KB chunks directly with SHA-256 hash and flow control.
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {isBusyTransfer ? (
                  <button
                    type="button"
                    onClick={() => sessionRef.current?.cancelActiveTransfer()}
                    className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-red-300 bg-white px-3 py-1.5 text-xs font-semibold text-red-700 hover:bg-red-50"
                  >
                    <XCircle className="h-3.5 w-3.5" aria-hidden="true" />
                    Cancel
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => void handleSendPacket()}
                    className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg bg-teal-700 px-4 py-1.5 text-xs font-semibold text-white hover:bg-teal-800"
                  >
                    <Send className="h-3.5 w-3.5" aria-hidden="true" />
                    {snapshot.transferStatus === 'completed' || snapshot.transferStatus === 'failed'
                      ? 'Send Again'
                      : 'Send Packet'}
                  </button>
                )}
              </div>
            </div>
          )}

          {snapshot.transferStatus === 'completed' && snapshot.remoteAckMessage && (
            <div className="rounded-lg border border-teal-200 bg-teal-50 p-3 text-xs text-teal-950 flex items-start gap-2">
              <CheckCircle2 className="h-4 w-4 text-teal-700 shrink-0 mt-0.5" aria-hidden="true" />
              <span>{snapshot.remoteAckMessage}</span>
            </div>
          )}
        </div>
      )}

      {/* RECEIVER FLOW */}
      {selectedRole === 'receiver' && (
        <div className="space-y-4">
          {!isConnected && !preview && (
            <>
              {/* Step 1: Apply Offer */}
              <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-xs font-semibold text-slate-900">
                    Step 1 · Paste Sender&apos;s Offer &amp; Apply Offer
                  </div>
                  <label className="inline-flex cursor-pointer items-center gap-1 text-[11px] font-semibold text-teal-700 hover:text-teal-800">
                    <FileUp className="h-3 w-3" aria-hidden="true" />
                    Load file
                    <input
                      type="file"
                      accept=".json,.txt,application/json,text/plain"
                      onChange={handleLoadSignalFile}
                      className="sr-only"
                    />
                  </label>
                </div>
                <textarea
                  rows={3}
                  value={remoteInputText}
                  onChange={(e) => setRemoteInputText(e.target.value)}
                  placeholder="Paste the Offer JSON text from the sending device here…"
                  aria-label="Paste sender offer text"
                  className="w-full rounded-lg border border-slate-300 bg-white p-2 font-mono text-[11px] text-slate-800 focus:border-teal-600 focus:outline-none"
                />
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={
                      !remoteInputText.trim() ||
                      snapshot.connectionStatus === 'gathering_answer'
                    }
                    onClick={() => void handleApplyOffer()}
                    className="min-h-[38px] rounded-lg border border-teal-700 bg-white px-3.5 py-1.5 text-xs font-semibold text-teal-800 hover:bg-teal-50 disabled:opacity-50"
                  >
                    Apply Offer
                  </button>
                  <button
                    type="button"
                    disabled={snapshot.connectionStatus !== 'offer_applied'}
                    onClick={() => void handleCreateAnswer()}
                    className="min-h-[38px] rounded-lg bg-teal-700 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-teal-800 disabled:opacity-40"
                  >
                    {snapshot.connectionStatus === 'gathering_answer'
                      ? 'Gathering…'
                      : 'Create Answer'}
                  </button>
                </div>
              </div>

              {/* Step 2: Copy Answer */}
              {snapshot.localSignalText && (
                <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-2">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-semibold text-slate-900">
                      Step 2 · Share Answer Back ({snapshot.localCandidateCount} candidate(s))
                    </span>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void handleCopySignal()}
                        className="inline-flex items-center gap-1 rounded border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-100"
                      >
                        {copiedSignal ? (
                          <>
                            <Check className="h-3 w-3 text-teal-700" aria-hidden="true" />
                            Copied
                          </>
                        ) : (
                          <>
                            <Copy className="h-3 w-3" aria-hidden="true" />
                            Copy Answer
                          </>
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          downloadTextFile(
                            `pathweave-answer-${snapshot.sessionId ?? 'session'}.json`,
                            snapshot.localSignalText!
                          )
                        }
                        className="inline-flex items-center gap-1 rounded border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-100"
                      >
                        <Download className="h-3 w-3" aria-hidden="true" />
                        Export
                      </button>
                    </div>
                  </div>
                  <textarea
                    readOnly
                    rows={3}
                    value={snapshot.localSignalText}
                    aria-label="Generated WebRTC answer text"
                    onFocus={(e) => e.currentTarget.select()}
                    className="w-full rounded-lg border border-slate-200 bg-slate-50 p-2 font-mono text-[11px] text-slate-700"
                  />
                </div>
              )}
            </>
          )}

          {isConnected && snapshot.transferStatus === 'receiving' && (
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => sessionRef.current?.cancelActiveTransfer()}
                className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg border border-red-300 bg-white px-3 py-1 text-xs font-semibold text-red-700 hover:bg-red-50"
              >
                <XCircle className="h-3.5 w-3.5" aria-hidden="true" />
                Cancel &amp; Discard
              </button>
            </div>
          )}

          {/* Received Verified Packet Preview & Explicit Import Confirmation */}
          {preview && conflicts && (
            <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <div className="text-sm font-semibold text-slate-900">
                    {preview.bundle.payload.packet.title}
                  </div>
                  <div className="mt-0.5 text-xs text-slate-500">
                    {preview.bundle.payload.packet.subjectId === 'math' ? 'Mathematics' : 'Science'}{' '}
                    · v{preview.bundle.payload.packet.version} ·{' '}
                    {formatByteSize(preview.bundle.rawSizeBytes)} · Schema{' '}
                    {preview.bundle.schemaVersion.toUpperCase()}
                  </div>
                </div>
                {preview.bundle.integrityStatus === 'verified_sha256' ? (
                  <span className="inline-flex items-center gap-1 rounded-md border border-teal-200 bg-teal-50 px-2 py-1 text-[11px] font-semibold text-teal-800">
                    <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                    SHA-256 Verified
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 rounded-md border border-amber-200 bg-amber-50 px-2 py-1 text-[11px] font-semibold text-amber-800">
                    <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
                    Legacy v1 (Unhashed)
                  </span>
                )}
              </div>

              <div className="rounded-md bg-slate-50 px-3 py-2 text-[11px] font-mono text-slate-600">
                Digest: {formatShortFingerprint(preview.bundle.computedSha256)}
              </div>

              <div className="grid grid-cols-3 gap-2 text-center text-xs">
                <div className="rounded-lg border border-slate-100 bg-slate-50 p-2.5">
                  <div className="font-mono text-base font-semibold text-slate-900 tabular-nums">
                    {preview.bundle.payload.lessons.length}
                  </div>
                  <div className="text-slate-600">
                    Lessons ({conflicts.newLessonIds.length} new)
                  </div>
                </div>
                <div className="rounded-lg border border-slate-100 bg-slate-50 p-2.5">
                  <div className="font-mono text-base font-semibold text-slate-900 tabular-nums">
                    {preview.bundle.payload.quizzes.length}
                  </div>
                  <div className="text-slate-600">
                    Quizzes ({conflicts.newQuizIds.length} new)
                  </div>
                </div>
                <div className="rounded-lg border border-slate-100 bg-slate-50 p-2.5">
                  <div className="font-mono text-base font-semibold text-slate-900 tabular-nums">
                    {preview.bundle.payload.quizQuestions.length}
                  </div>
                  <div className="text-slate-600">
                    Questions ({conflicts.newQuestionIds.length} new)
                  </div>
                </div>
              </div>

              {conflicts.isDuplicatePacket && (
                <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs text-slate-700">
                  <span className="font-semibold text-slate-900">Duplicate detected: </span>
                  {conflicts.duplicateReason} Existing progress and records are unchanged.
                </div>
              )}

              {!conflicts.isDuplicatePacket && conflicts.requiresOverwriteConfirmation && (
                <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950 space-y-2">
                  <div className="font-semibold">
                    Existing content conflict ({totalConflicts} modified item(s))
                  </div>
                  <p className="leading-relaxed">
                    {conflicts.conflictingLessons.length} lesson(s),{' '}
                    {conflicts.conflictingQuizzes.length} quiz(zes), and{' '}
                    {conflicts.conflictingQuestions.length} question(s) already exist locally with
                    different content. Student progress and quiz attempts are never overwritten.
                  </p>
                  <label className="flex items-start gap-2 cursor-pointer pt-1">
                    <input
                      type="checkbox"
                      checked={confirmOverwrite}
                      onChange={(e) => setConfirmOverwrite(e.target.checked)}
                      className="mt-0.5 h-4 w-4 rounded border-amber-400 text-teal-700"
                    />
                    <span>Confirm replacing conflicting local lessons/quizzes/questions</span>
                  </label>
                </div>
              )}

              {importResult && (
                <div
                  className={`rounded-lg border p-3 text-xs flex items-start gap-2 ${
                    importResult.imported
                      ? 'border-teal-200 bg-teal-50 text-teal-950'
                      : 'border-slate-200 bg-slate-50 text-slate-800'
                  }`}
                >
                  <CheckCircle2
                    className={`h-4 w-4 shrink-0 mt-0.5 ${
                      importResult.imported ? 'text-teal-700' : 'text-slate-500'
                    }`}
                    aria-hidden="true"
                  />
                  <span>{importResult.message}</span>
                </div>
              )}

              {!importResult?.imported && (
                <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => handleReset('receiver')}
                    className="min-h-[38px] rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                  >
                    Discard
                  </button>

                  {conflicts.isDuplicatePacket ? null : conflicts.requiresOverwriteConfirmation ? (
                    <>
                      {totalNewItems > 0 && (
                        <button
                          type="button"
                          disabled={importing}
                          onClick={() => void handleImportReceived('skip_conflicts')}
                          className="min-h-[38px] rounded-lg border border-teal-200 bg-teal-50 px-3 py-1.5 text-xs font-semibold text-teal-800 hover:bg-teal-100 disabled:opacity-50"
                        >
                          Import {totalNewItems} New Only
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={importing || !confirmOverwrite}
                        onClick={() => void handleImportReceived('overwrite_conflicts')}
                        className="min-h-[38px] rounded-lg bg-amber-700 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-amber-800 disabled:opacity-40"
                      >
                        {importing ? 'Importing…' : 'Overwrite & Import'}
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      disabled={importing}
                      onClick={() => void handleImportReceived('skip_conflicts')}
                      className="min-h-[38px] rounded-lg bg-teal-700 px-4 py-1.5 text-xs font-semibold text-white hover:bg-teal-800 disabled:opacity-50"
                    >
                      {importing ? 'Saving Offline…' : 'Confirm & Import Packet'}
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Progress Bar */}
      {snapshot.progress && (
        <div className="rounded-lg border border-slate-200 bg-white p-3.5 space-y-1.5">
          <div className="flex items-center justify-between text-xs text-slate-700 tabular-nums">
            <span className="font-medium truncate pr-2">{snapshot.progress.packetTitle}</span>
            <span className="font-mono font-semibold text-teal-800 shrink-0">
              {snapshot.progress.percentage}%
            </span>
          </div>
          <div className="h-2 w-full overflow-hidden rounded-full bg-slate-100">
            <div
              className="h-full bg-teal-700 transition-all duration-150"
              style={{ width: `${snapshot.progress.percentage}%` }}
            />
          </div>
          <div className="flex items-center justify-between text-[11px] text-slate-500 font-mono tabular-nums">
            <span>
              {formatByteSize(snapshot.progress.bytesTransferred)} /{' '}
              {formatByteSize(snapshot.progress.totalBytes)}
            </span>
            <span>
              {snapshot.progress.chunksTransferred} / {snapshot.progress.totalChunks} chunks
            </span>
          </div>
        </div>
      )}

      {/* Retry shortcut after failed / disconnected state */}
      {(snapshot.connectionStatus === 'failed' ||
        snapshot.connectionStatus === 'disconnected' ||
        snapshot.transferStatus === 'failed') && (
        <div className="flex justify-end">
          <button
            type="button"
            onClick={() => handleReset(selectedRole)}
            className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-50"
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
            Retry New Session
          </button>
        </div>
      )}
    </div>
  );
};
