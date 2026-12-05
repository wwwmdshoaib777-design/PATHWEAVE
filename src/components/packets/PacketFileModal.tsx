import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FileUp,
  Package,
  ShieldAlert,
  ShieldCheck,
  X,
} from 'lucide-react';
import { usePathweave } from '../../context/PathweaveContext';
import { formatShortFingerprint } from '../../modules/packets/packetCrypto';
import {
  PacketConflictPolicy,
  PacketImportPreview,
  PacketImportResult,
} from '../../modules/packets/packetService';
import { MAX_PACKET_BYTES } from '../../modules/packets/packetValidation';
import { LearningPacket } from '../../types/domain';
import { PeerTransferPanel } from './PeerTransferPanel';

interface PacketFileModalProps {
  open: boolean;
  onClose: () => void;
  initialMode?: 'import' | 'export' | 'p2p';
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(2)} MB`;
}

export const PacketFileModal: React.FC<PacketFileModalProps> = ({
  open,
  onClose,
  initialMode = 'import',
}) => {
  const { learningPackets, exportPacketJson, inspectPacketFile, importVerifiedPacket } =
    usePathweave();

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [mode, setMode] = useState<'import' | 'export' | 'p2p'>(initialMode);
  const [selectedFileName, setSelectedFileName] = useState<string | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [importing, setImporting] = useState(false);
  const [exportingId, setExportingId] = useState<string | null>(null);
  const [exportNotice, setExportNotice] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [preview, setPreview] = useState<PacketImportPreview | null>(null);
  const [confirmOverwrite, setConfirmOverwrite] = useState(false);
  const [importResult, setImportResult] = useState<PacketImportResult | null>(null);

  useEffect(() => {
    if (open) {
      setMode(initialMode);
    }
  }, [initialMode, open]);

  if (!open) {
    return null;
  }

  const resetImportState = () => {
    setSelectedFileName(null);
    setErrorMessage(null);
    setPreview(null);
    setConfirmOverwrite(false);
    setImportResult(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const handleClose = () => {
    resetImportState();
    setExportNotice(null);
    onClose();
  };

  const handleFileChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;

    setSelectedFileName(file.name);
    setErrorMessage(null);
    setPreview(null);
    setConfirmOverwrite(false);
    setImportResult(null);
    setInspecting(true);

    try {
      const inspection = await inspectPacketFile(file);
      if (!inspection.ok) {
        setErrorMessage(inspection.error);
        return;
      }
      setPreview(inspection.preview);
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Unable to read or verify the selected packet file.'
      );
    } finally {
      setInspecting(false);
    }
  };

  const handleImport = async (policy: PacketConflictPolicy) => {
    if (!preview || importing) return;
    setImporting(true);
    setErrorMessage(null);
    try {
      const result = await importVerifiedPacket(preview, { conflictPolicy: policy });
      setImportResult(result);
      if (!result.imported && result.status === 'integrity_failed') {
        setErrorMessage(result.message);
      }
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Failed to save imported learning packet.'
      );
    } finally {
      setImporting(false);
    }
  };

  const handleExport = async (packet: LearningPacket) => {
    setExportingId(packet.id);
    setExportNotice(null);
    setErrorMessage(null);
    try {
      const res = await exportPacketJson(packet);
      setExportNotice(
        `Exported ${res.filename} (${formatByteSize(res.byteSize)}) · SHA-256 ${formatShortFingerprint(res.digest)}`
      );
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Unable to generate verified learning packet file.'
      );
    } finally {
      setExportingId(null);
    }
  };

  const maxMb = Math.round(MAX_PACKET_BYTES / (1024 * 1024));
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

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="packet-file-modal-title"
    >
      <div className="w-full max-w-xl max-h-[90vh] overflow-y-auto rounded-xl border border-slate-200 bg-white shadow-xl">
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
          <div className="flex items-center gap-2.5">
            <Package className="h-5 w-5 text-teal-700" aria-hidden="true" />
            <div>
              <h2
                id="packet-file-modal-title"
                className="text-base font-semibold text-slate-900"
              >
                Offline Learning Packet Files
              </h2>
              <p className="text-xs text-slate-500">
                SHA-256 verified educational packets · No personal or account data included
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleClose}
            aria-label="Close packet dialog"
            className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-800"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="border-b border-slate-200 bg-slate-50 px-5 py-2.5 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => {
              setMode('import');
              setErrorMessage(null);
            }}
            className={`min-h-[34px] rounded-md px-3 py-1.5 text-xs font-semibold transition-colors ${
              mode === 'import'
                ? 'bg-white text-teal-800 shadow-sm border border-slate-200'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Import File
          </button>
          <button
            type="button"
            onClick={() => {
              setMode('export');
              setErrorMessage(null);
            }}
            className={`min-h-[34px] rounded-md px-3 py-1.5 text-xs font-semibold transition-colors ${
              mode === 'export'
                ? 'bg-white text-teal-800 shadow-sm border border-slate-200'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Export File ({learningPackets.length})
          </button>
          <button
            type="button"
            onClick={() => {
              setMode('p2p');
              setErrorMessage(null);
            }}
            className={`min-h-[34px] rounded-md px-3 py-1.5 text-xs font-semibold transition-colors ${
              mode === 'p2p'
                ? 'bg-white text-teal-800 shadow-sm border border-slate-200'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Nearby P2P (WebRTC)
          </button>
        </div>

        <div className="p-5 space-y-4">
          {errorMessage && mode !== 'p2p' && (
            <div className="rounded-lg border border-red-200 bg-red-50 p-3.5 text-xs text-red-900 flex items-start gap-2.5">
              <ShieldAlert className="h-4 w-4 text-red-700 shrink-0 mt-0.5" aria-hidden="true" />
              <div>
                <div className="font-semibold">Packet Rejected</div>
                <p className="mt-0.5 leading-relaxed">{errorMessage}</p>
              </div>
            </div>
          )}

          {mode === 'p2p' ? (
            <PeerTransferPanel />
          ) : mode === 'import' ? (
            <>
              <div className="rounded-lg border border-dashed border-slate-300 bg-slate-50 p-5 text-center">
                <FileUp className="mx-auto h-6 w-6 text-teal-700" aria-hidden="true" />
                <p className="mt-2 text-sm font-medium text-slate-900">
                  Choose a verified packet file to inspect
                </p>
                <p className="mt-1 text-xs text-slate-500">
                  Supports v2 <span className="font-mono">.pathweave.json</span> and legacy v1{' '}
                  <span className="font-mono">.json</span> files up to {maxMb} MB.
                </p>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".pathweave.json,.json,application/json"
                  onChange={handleFileChange}
                  className="sr-only"
                  id="pathweave-packet-file-input"
                />
                <label
                  htmlFor="pathweave-packet-file-input"
                  className="mt-3 inline-flex min-h-[38px] cursor-pointer items-center gap-2 rounded-lg bg-teal-700 px-4 py-2 text-xs font-semibold text-white hover:bg-teal-800"
                >
                  {inspecting ? 'Verifying SHA-256…' : 'Select Packet File'}
                </label>
                {selectedFileName && (
                  <p className="mt-2 text-xs text-slate-600 font-mono truncate">
                    {selectedFileName}
                  </p>
                )}
              </div>

              {preview && conflicts && (
                <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-3">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <div className="text-sm font-semibold text-slate-900">
                        {preview.bundle.payload.packet.title}
                      </div>
                      <div className="mt-0.5 text-xs text-slate-500">
                        {preview.bundle.payload.packet.subjectId === 'math'
                          ? 'Mathematics'
                          : 'Science'}{' '}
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
                        {conflicts.conflictingQuestions.length} question(s) already exist locally
                        with different content. Your student progress and quiz attempts will always
                        be preserved.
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
                        onClick={resetImportState}
                        className="min-h-[38px] rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                      >
                        Cancel
                      </button>

                      {conflicts.isDuplicatePacket ? null : conflicts.requiresOverwriteConfirmation ? (
                        <>
                          {totalNewItems > 0 && (
                            <button
                              type="button"
                              disabled={importing}
                              onClick={() => handleImport('skip_conflicts')}
                              className="min-h-[38px] rounded-lg border border-teal-200 bg-teal-50 px-3 py-1.5 text-xs font-semibold text-teal-800 hover:bg-teal-100 disabled:opacity-50"
                            >
                              Import {totalNewItems} New Only
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={importing || !confirmOverwrite}
                            onClick={() => handleImport('overwrite_conflicts')}
                            className="min-h-[38px] rounded-lg bg-amber-700 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-amber-800 disabled:opacity-40"
                          >
                            {importing ? 'Importing…' : 'Overwrite & Import'}
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          disabled={importing}
                          onClick={() => handleImport('skip_conflicts')}
                          className="min-h-[38px] rounded-lg bg-teal-700 px-4 py-1.5 text-xs font-semibold text-white hover:bg-teal-800 disabled:opacity-50"
                        >
                          {importing ? 'Saving Offline…' : 'Import to IndexedDB'}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}
            </>
          ) : (
            <div className="space-y-3">
              {exportNotice && (
                <div className="rounded-lg border border-teal-200 bg-teal-50 p-3 text-xs text-teal-950 flex items-start gap-2">
                  <ShieldCheck className="h-4 w-4 text-teal-700 shrink-0 mt-0.5" aria-hidden="true" />
                  <span className="font-mono break-all">{exportNotice}</span>
                </div>
              )}

              <div className="divide-y divide-slate-100 rounded-xl border border-slate-200">
                {learningPackets.map((packet) => (
                  <div
                    key={packet.id}
                    className="p-3.5 flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0">
                      <div className="text-sm font-semibold text-slate-900 truncate">
                        {packet.title}
                      </div>
                      <div className="text-xs text-slate-500 tabular-nums">
                        {packet.lessonIds.length} lessons · v{packet.version}
                        {packet.receivedVia === 'p2p_webrtc'
                          ? ' · Received via P2P'
                          : packet.receivedVia === 'file_import'
                            ? ' · Imported'
                            : ''}
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={exportingId === packet.id}
                      onClick={() => handleExport(packet)}
                      className="inline-flex min-h-[36px] shrink-0 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50 self-start sm:self-auto"
                    >
                      <Download className="h-3.5 w-3.5 text-teal-700" aria-hidden="true" />
                      {exportingId === packet.id ? 'Signing…' : 'Export .pathweave.json'}
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
