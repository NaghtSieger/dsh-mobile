import React, { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { useAppStore } from '../store';
import type { AskQuestionAnswer, AskQuestionItem, AskQuestionOption, AskQuestionPayload } from '../types';
import { spliceDictationAtSelection } from '../utils';
import { IconCheck, IconClose, IconMic } from './Icons';

interface AskQuestionCardProps {
  question: AskQuestionPayload;
  hostId?: string;
  onSubmit: (payload: {
    selectedIds?: string[];
    writeInText?: string;
    answers?: AskQuestionAnswer[];
    action: 'submit' | 'dismiss';
  }) => Promise<void>;
}

interface NormalizedQuestionStep {
  prompt: string;
  multiple: boolean;
  allowWriteIn: boolean;
  options: Array<AskQuestionOption & { cleanLabel: string; isRecommended: boolean }>;
}

interface StepAnswerDraft {
  selectedIds: string[];
  otherSelected: boolean;
  writeInText: string;
}

function normalizeQuestionOption(opt: AskQuestionOption | string, idx: number): AskQuestionOption & {
  cleanLabel: string;
  isRecommended: boolean;
} {
  const rawObj: AskQuestionOption =
    typeof opt === 'string' ? { id: opt, label: opt } : { id: opt.id || String(idx), label: opt.label || opt.id || `Option ${idx + 1}`, description: opt.description, recommended: opt.recommended };
  const recTagRe = /[（(]\s*(?:recommended|推荐)\s*[）)]/i;
  const recMatch = rawObj.label.match(recTagRe);
  const isRecommended = Boolean(rawObj.recommended || recMatch);
  const cleanLabel = (recMatch ? rawObj.label.replace(recTagRe, ' ').replace(/\s+/g, ' ') : rawObj.label).trim() || rawObj.label;
  return {
    ...rawObj,
    cleanLabel,
    isRecommended,
  };
}

function normalizeQuestions(payload: AskQuestionPayload): NormalizedQuestionStep[] {
  if (Array.isArray(payload.questions) && payload.questions.length > 0) {
    return payload.questions.map((q: AskQuestionItem) => ({
      prompt: q.question || q.prompt || payload.prompt || payload.question || '请确认选项',
      multiple: Boolean(q.isMultiSelect ?? q.multiple),
      allowWriteIn: q.allowWriteIn !== false,
      options: (q.options || []).map((o, idx) => normalizeQuestionOption(o, idx)),
    }));
  }
  return [
    {
      prompt: payload.question || payload.prompt || '请确认选项',
      multiple: Boolean(payload.multiple),
      allowWriteIn: payload.allowWriteIn !== false,
      options: (payload.options || []).map((o, idx) => normalizeQuestionOption(o, idx)),
    },
  ];
}

export const AskQuestionCard: React.FC<AskQuestionCardProps> = ({ question, hostId, onSubmit }) => {
  const { focusedQuestionId, prefs, showToast } = useAppStore();
  const cardRef = useRef<HTMLDivElement | null>(null);
  const steps = useMemo(() => normalizeQuestions(question), [question]);
  const [stepIdx, setStepIdx] = useState(0);
  const [busy, setBusy] = useState(false);
  const [recording, setRecording] = useState(false);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const writeInRef = useRef<HTMLInputElement | null>(null);

  const [drafts, setDrafts] = useState<StepAnswerDraft[]>(() =>
    steps.map((step, idx) => {
      const savedAns = question.answers?.find((a) => a.questionIndex === idx);
      const rawItem = question.questions?.[idx];
      const initSelected =
        savedAns?.selectedIds ||
        rawItem?.selectedIds ||
        (idx === 0 ? question.selectedIds : undefined) ||
        [];
      const initWriteIn =
        savedAns?.writeInText ??
        rawItem?.writeInText ??
        (idx === 0 ? question.writeInText : undefined) ??
        '';
      return {
        selectedIds: initSelected,
        otherSelected: Boolean(initWriteIn && (step.multiple || initSelected.length === 0)),
        writeInText: initWriteIn,
      };
    }),
  );

  useEffect(() => {
    if (focusedQuestionId && focusedQuestionId === question.id && cardRef.current) {
      cardRef.current.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [focusedQuestionId, question.id]);

  useEffect(() => {
    setDrafts((prev) => {
      if (prev.length === steps.length) return prev;
      return steps.map((_, idx) => prev[idx] || { selectedIds: [], otherSelected: false, writeInText: '' });
    });
  }, [steps]);

  const safeIdx = Math.min(stepIdx, Math.max(0, steps.length - 1));
  const currentStep = steps[safeIdx];
  const currentDraft = drafts[safeIdx] || { selectedIds: [], otherSelected: false, writeInText: '' };
  const isDone = question.state !== 'pending';
  const totalSteps = steps.length;

  const updateCurrentDraft = (updater: (prev: StepAnswerDraft) => StepAnswerDraft) => {
    setDrafts((prev) => prev.map((d, i) => (i === safeIdx ? updater(d) : d)));
  };

  const toggleOption = (id: string) => {
    if (isDone) return;
    updateCurrentDraft((prev) => {
      if (currentStep.multiple) {
        const nextSel = prev.selectedIds.includes(id)
          ? prev.selectedIds.filter((x) => x !== id)
          : [...prev.selectedIds, id];
        return { ...prev, selectedIds: nextSel };
      }
      // Single-select: predefined option vs Other write-in are mutually exclusive (CHAT-27)
      return {
        ...prev,
        selectedIds: [id],
        otherSelected: false,
      };
    });
  };

  const toggleOther = () => {
    if (isDone) return;
    updateCurrentDraft((prev) => {
      const nextOther = !prev.otherSelected;
      if (currentStep.multiple) {
        return { ...prev, otherSelected: nextOther };
      }
      return {
        ...prev,
        selectedIds: nextOther ? [] : prev.selectedIds,
        otherSelected: nextOther,
      };
    });
    window.requestAnimationFrame(() => writeInRef.current?.focus());
  };

  const handleWriteInChange = (val: string) => {
    if (isDone) return;
    updateCurrentDraft((prev) => {
      if (currentStep.multiple) {
        return { ...prev, writeInText: val, otherSelected: Boolean(val.trim()) || prev.otherSelected };
      }
      // Single-select: typing in Other activates Other and clears predefined radio selection
      if (val.trim()) {
        return { selectedIds: [], otherSelected: true, writeInText: val };
      }
      return { ...prev, writeInText: val };
    });
  };

  const handleToggleMic = async () => {
    if (recording) {
      mediaRecorderRef.current?.stop();
      setRecording(false);
      return;
    }
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      showToast('当前环境不支持录音听写', 'warning');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : MediaRecorder.isTypeSupported('audio/mp4')
          ? 'audio/mp4'
          : '';
      const rec = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      const chunks: BlobPart[] = [];
      rec.ondataavailable = (ev) => {
        if (ev.data.size > 0) chunks.push(ev.data);
      };
      rec.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        setRecording(false);
        if (chunks.length === 0) return;
        try {
          const blob = new Blob(chunks, { type: rec.mimeType || 'audio/webm' });
          const res = await api.transcribeDictation(blob, {
            lang: prefs.dictationLang === 'auto' ? undefined : prefs.dictationLang,
            hostId,
            mimeType: blob.type,
          });
          if (res.text?.trim()) {
            const el = writeInRef.current;
            const cur = currentDraft.writeInText;
            const spliced = spliceDictationAtSelection(
              cur,
              el?.selectionStart ?? cur.length,
              el?.selectionEnd ?? cur.length,
              res.text,
            );
            handleWriteInChange(spliced.text);
          }
        } catch (err) {
          showToast(err instanceof Error ? err.message : '语音转写失败', 'error');
        }
      };
      mediaRecorderRef.current = rec;
      setRecording(true);
      rec.start();
    } catch {
      showToast('无法访问麦克风权限', 'error');
    }
  };

  const isStepAnswered = (step: NormalizedQuestionStep, draft?: StepAnswerDraft): boolean => {
    if (!draft) return false;
    if (step.multiple) {
      return draft.selectedIds.length > 0 || (draft.otherSelected && Boolean(draft.writeInText.trim()));
    }
    if (draft.otherSelected || step.options.length === 0) {
      return Boolean(draft.writeInText.trim());
    }
    return draft.selectedIds.length > 0;
  };

  const allStepsValid = steps.every((st, i) => isStepAnswered(st, drafts[i]));
  const currentStepValid = isStepAnswered(currentStep, currentDraft);

  const buildAnswersPayload = (): AskQuestionAnswer[] =>
    steps.map((step, i) => {
      const d = drafts[i] || { selectedIds: [], otherSelected: false, writeInText: '' };
      if (!step.multiple) {
        if (d.otherSelected || step.options.length === 0) {
          return {
            questionIndex: i,
            selectedIds: [],
            writeInText: d.writeInText.trim() || undefined,
          };
        }
        return {
          questionIndex: i,
          selectedIds: d.selectedIds,
          writeInText: undefined,
        };
      }
      return {
        questionIndex: i,
        selectedIds: d.selectedIds,
        writeInText: d.writeInText.trim() ? d.writeInText.trim() : undefined,
      };
    });

  const handleAction = async (action: 'submit' | 'dismiss') => {
    if (busy || isDone) return;
    setBusy(true);
    try {
      const answers = action === 'submit' ? buildAnswersPayload() : undefined;
      const first = answers?.[0];
      await onSubmit({
        selectedIds: action === 'submit' ? first?.selectedIds : undefined,
        writeInText: action === 'submit' ? first?.writeInText : undefined,
        answers,
        action,
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      ref={cardRef}
      className={`g-card prts-corner-tri r-sm p-3 space-y-2.5 border ${
        focusedQuestionId === question.id ? 'ring-1 ring-[var(--g-cyan)]' : ''
      }`}
      style={{ borderColor: isDone ? 'var(--g-rule)' : 'var(--g-cyan-ring)' }}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="space-y-0.5 min-w-0 flex-1">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="prts-inv">ASK</span>
            {totalSteps > 1 && (
              <span className="text-[10.5px] font-mono px-1.5 py-0.5 rounded bg-[var(--g-cyan-soft)] g-cyan font-semibold tabular-nums">
                问题 {safeIdx + 1} / {totalSteps}
              </span>
            )}
            <span className="text-[10.5px] font-mono g-ink-3">
              {currentStep.multiple ? '多选确认' : '单选确认'}
            </span>
            {isDone && (
              <span className="text-[10px] font-mono g-cyan">
                · {question.state === 'submitted' ? '已提交' : '已忽略'}
              </span>
            )}
          </div>
          <div className="text-[13px] font-medium g-ink-1 leading-snug">{currentStep.prompt}</div>
        </div>

        {!isDone && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleAction('dismiss')}
            aria-label="忽略问答卡片"
            className="g-ghost w-7 h-7 flex items-center justify-center g-ink-3 shrink-0"
          >
            <IconClose className="w-3.5 h-3.5" />
          </button>
        )}
      </div>

      {currentStep.options.length > 0 && (
        <div className="space-y-1.5">
          {currentStep.options.map((opt) => {
            const on =
              currentDraft.selectedIds.includes(opt.id) &&
              (currentStep.multiple || !currentDraft.otherSelected);
            return (
              <button
                key={opt.id}
                type="button"
                disabled={isDone}
                onClick={() => toggleOption(opt.id)}
                className={`w-full px-2.5 py-2 r-sm border text-left flex items-start gap-2 transition ${
                  on ? 'g-card-2 border-[var(--g-cyan-ring)]' : 'g-card hover:bg-[var(--g-hover)]'
                }`}
              >
                <span
                  className={`w-4 h-4 mt-0.5 ${currentStep.multiple ? 'rounded-[3px]' : 'rounded-full'} border flex items-center justify-center shrink-0 ${
                    on
                      ? 'border-[var(--g-cyan)] bg-[var(--g-cyan)] text-[var(--g-cyan-ink)]'
                      : 'border-[var(--g-rule-2)]'
                  }`}
                >
                  {on && <IconCheck className="w-2.5 h-2.5" />}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-[12.5px] font-medium g-ink-1">{opt.cleanLabel}</span>
                    {opt.isRecommended && (
                      <span className="text-[9.5px] font-mono px-1.5 py-0.5 rounded bg-[var(--g-cyan-soft)] g-cyan font-semibold">
                        Recommended
                      </span>
                    )}
                  </div>
                  {opt.description && <div className="text-[11px] g-ink-3 mt-0.5">{opt.description}</div>}
                </div>
              </button>
            );
          })}
        </div>
      )}

      {(currentStep.allowWriteIn || currentStep.options.length === 0) && !isDone && (
        <div className="space-y-1.5">
          {currentStep.options.length > 0 && (
            <button
              type="button"
              onClick={toggleOther}
              className={`w-full px-2.5 py-1.5 r-sm border text-left flex items-center gap-2 transition ${
                currentDraft.otherSelected
                  ? 'g-card-2 border-[var(--g-cyan-ring)]'
                  : 'g-card hover:bg-[var(--g-hover)]'
              }`}
            >
              <span
                className={`w-4 h-4 ${currentStep.multiple ? 'rounded-[3px]' : 'rounded-full'} border flex items-center justify-center shrink-0 ${
                  currentDraft.otherSelected
                    ? 'border-[var(--g-cyan)] bg-[var(--g-cyan)] text-[var(--g-cyan-ink)]'
                    : 'border-[var(--g-rule-2)]'
                }`}
              >
                {currentDraft.otherSelected && <IconCheck className="w-2.5 h-2.5" />}
              </span>
              <span className="text-[12px] font-medium g-ink-2">Other (其他 / 自定义回答)</span>
            </button>
          )}
          <div className="flex items-center gap-1.5">
            <input
              ref={writeInRef}
              type="text"
              value={currentDraft.writeInText}
              onFocus={() => {
                if (!currentStep.multiple && currentStep.options.length > 0 && currentDraft.writeInText.trim()) {
                  updateCurrentDraft((prev) => ({ ...prev, selectedIds: [], otherSelected: true }));
                }
              }}
              onChange={(e) => handleWriteInChange(e.target.value)}
              placeholder={
                currentStep.multiple
                  ? '或补充其他自定义说明...'
                  : currentStep.options.length > 0
                    ? '填写 Other 自定义回答（与上方单选项互斥）...'
                    : '输入你的回答...'
              }
              aria-label="自定义补充回答"
              className="flex-1 h-8 px-2.5 rounded-lg bg-[var(--g-glass-card)] border g-rule-2 text-[12.5px] g-ink-1 outline-none focus:border-[var(--g-cyan-ring)]"
            />
            <button
              type="button"
              onClick={() => void handleToggleMic()}
              aria-label="语音输入回答"
              title="语音听写"
              className={`g-ghost w-8 h-8 rounded-lg flex items-center justify-center shrink-0 ${
                recording ? 'text-rose-400 animate-pulse' : 'g-ink-3'
              }`}
            >
              <IconMic className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Submitted summary for completed multi-question wizards */}
      {isDone && question.state === 'submitted' && (currentDraft.writeInText || totalSteps > 1) && (
        <div className="pt-1 border-t g-rule space-y-1 text-[11px] font-mono g-ink-3">
          {currentDraft.writeInText && <div>自定义回答: {currentDraft.writeInText}</div>}
          {totalSteps > 1 && (
            <div className="flex items-center gap-1.5 pt-0.5">
              {steps.map((_, i) => (
                <button
                  key={i}
                  type="button"
                  onClick={() => setStepIdx(i)}
                  className={`px-2 py-0.5 rounded text-[10px] border ${
                    i === safeIdx ? 'border-[var(--g-cyan-ring)] g-cyan' : 'g-rule g-ink-4'
                  }`}
                >
                  Q{i + 1}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {!isDone && (
        <div className="flex items-center justify-between gap-2 pt-0.5">
          {totalSteps > 1 ? (
            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled={safeIdx === 0}
                onClick={() => setStepIdx((i) => Math.max(0, i - 1))}
                className="g-card h-8 px-2.5 text-[11.5px] font-mono g-ink-2 disabled:opacity-35"
              >
                ← 上一题
              </button>
              {safeIdx < totalSteps - 1 && (
                <button
                  type="button"
                  onClick={() => setStepIdx((i) => Math.min(totalSteps - 1, i + 1))}
                  className="g-card h-8 px-2.5 text-[11.5px] font-mono g-cyan"
                >
                  下一题 →
                </button>
              )}
            </div>
          ) : (
            <div />
          )}

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleAction('dismiss')}
              className="g-ghost h-8 px-3 text-[11.5px] g-ink-3"
            >
              跳过
            </button>
            {totalSteps > 1 && safeIdx < totalSteps - 1 && !allStepsValid ? (
              <button
                type="button"
                disabled={!currentStepValid}
                onClick={() => setStepIdx((i) => Math.min(totalSteps - 1, i + 1))}
                className="g-cta h-8 px-4 text-[12px] font-medium disabled:opacity-40"
              >
                下一题 ({safeIdx + 1}/{totalSteps})
              </button>
            ) : (
              <button
                type="button"
                disabled={busy || !allStepsValid}
                onClick={() => void handleAction('submit')}
                className="g-cta h-8 px-4 text-[12px] font-medium disabled:opacity-40"
              >
                {busy ? '提交中...' : totalSteps > 1 ? `确认提交 (${totalSteps} 题)` : '确认提交'}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
