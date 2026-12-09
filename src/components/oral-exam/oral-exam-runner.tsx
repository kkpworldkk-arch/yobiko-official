"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowRight, BookOpen, CheckCircle2, ChevronDown, Keyboard, ListChecks, Loader2, Mic, MicOff, PenLine, Play, RotateCcw, Send, Shuffle, TriangleAlert, Volume2, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { HandwritingPad, type HandwritingPadHandle } from "@/components/oral-exam/handwriting-pad";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { masteryLevelLabel } from "@/lib/oral-exam-mastery";
import { isNativeApp, startNativeSpeech } from "@/lib/native-speech";
import { formatRelativeTimeJa } from "@/lib/format";
import type { OralExamQuestionKind } from "@/lib/oral-exam-mastery";
import type {
  OralExamAttempt,
  OralExamBook,
  OralExamFilterOptions,
  OralExamInputMode,
  OralExamMastery,
} from "@/lib/types";
import { UnderlinedText } from "@/components/underlined-text";
import { stripUnderline } from "@/lib/prompt-markup";

interface QueueQuestion {
  id: string;
  problemNumber: number | null;
  subLabel: string;
  problemType: string;
  speechText: string;
  category: string;
  prompt: string;
  figures?: string[];
  kind: OralExamQuestionKind;
  mastery: OralExamMastery | null;
}

interface AttemptResult {
  attempt: OralExamAttempt;
  source: "claude" | "demo";
  mastery: { level: number; label: string; nextReviewAt: string | null };
  speed: "瞬答" | "標準" | "じっくり";
}

// ブラウザのWeb Speech APIは標準のDOM型定義に含まれないため、最小限の型のみ宣言する
interface SpeechRecognitionResultLike {
  isFinal: boolean;
  0: { transcript: string };
}
interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: SpeechRecognitionResultLike[];
}
interface SpeechRecognitionLike extends EventTarget {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  start: () => void;
  stop: () => void;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
}

function getSpeechRecognitionCtor(): (new () => SpeechRecognitionLike) | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    SpeechRecognition?: new () => SpeechRecognitionLike;
    webkitSpeechRecognition?: new () => SpeechRecognitionLike;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

// onEnd は読み上げが終わったとき（読み上げできない環境では即座に）呼ばれる。
function speak(text: string, onEnd?: () => void) {
  if (typeof window === "undefined" || !window.speechSynthesis) {
    onEnd?.();
    return;
  }
  window.speechSynthesis.cancel();
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.lang = "ja-JP";
  utterance.rate = 0.98;
  if (onEnd) {
    utterance.onend = onEnd;
    utterance.onerror = onEnd;
  }
  window.speechSynthesis.speak(utterance);
}

// 章リスト（参考書の掲載順）から、開始〜終了の章をまとめて切り出す。未指定なら絞り込まない。
function chapterRange(chapters: string[], start: string, end: string): string[] | undefined {
  if (!start && !end) return undefined;
  const startIndex = start ? chapters.indexOf(start) : 0;
  const endIndex = end ? chapters.indexOf(end) : chapters.length - 1;
  if (startIndex < 0 || endIndex < 0) return undefined;
  return chapters.slice(Math.min(startIndex, endIndex), Math.max(startIndex, endIndex) + 1);
}

interface RangeOption {
  value: string;
  label: string;
}

// 「開始 〜 終了」の2つのプルダウンで範囲を選ぶ。開始だけ選ぶとその1つに絞り、終了を広げて範囲にする。
function RangeSelect({
  label,
  allLabel,
  options,
  start,
  end,
  onChange,
}: {
  label: string;
  allLabel: string;
  options: RangeOption[];
  start: string;
  end: string;
  onChange: (start: string, end: string) => void;
}) {
  const indexOf = (value: string) => options.findIndex((option) => option.value === value);
  const labelOf = (value: string | null, placeholder: string) =>
    options.find((option) => option.value === value)?.label ?? placeholder;
  const startIndex = start ? indexOf(start) : 0;
  const endOptions = options.slice(Math.max(startIndex, 0));

  function handleStartChange(value: string | null) {
    if (!value || value === "all") {
      onChange("", "");
      return;
    }
    const keepEnd = end && indexOf(end) >= indexOf(value);
    onChange(value, keepEnd ? end : value);
  }

  function handleEndChange(value: string | null) {
    if (!value) return;
    onChange(start || options[0].value, value);
  }

  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-caption text-slate-500">{label}</span>
      <div className="flex items-center gap-2">
        <Select value={start} onValueChange={(value) => handleStartChange(value as string | null)}>
          <SelectTrigger aria-label={`${label}（開始）`} className="min-w-0 flex-1">
            <SelectValue>{(value: string | null) => labelOf(value, allLabel)}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{allLabel}</SelectItem>
            {options.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <span className="shrink-0 text-body-sm text-slate-500">〜</span>
        <Select value={end} onValueChange={(value) => handleEndChange(value as string | null)}>
          <SelectTrigger aria-label={`${label}（終了）`} className="min-w-0 flex-1">
            <SelectValue>{(value: string | null) => labelOf(value, start ? "最後まで" : "—")}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            {endOptions.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    </div>
  );
}

type FilterMode = "all" | "chapter" | "type" | "page" | "number";

type Stage = "loading" | "no-books" | "idle" | "active" | "feedback" | "complete" | "all-clear";

interface DailyCandidate {
  id: string;
  bookTitle: string;
  category: string;
  problemNumber: number | null;
  subLabel: string;
  problemType: string;
  prompt: string;
  reason: "incorrect" | "slow" | "correct";
}

interface DailySource {
  day: string;
  isYesterday: boolean;
  candidates: DailyCandidate[];
}

const DAILY_MAX_QUESTIONS = 10;
const DAILY_REASON_LABEL: Record<DailyCandidate["reason"], string> = {
  incorrect: "間違えた",
  slow: "時間がかかった",
  correct: "正解",
};

// "2026-11-11" → "11月11日"
function formatDay(day: string): string {
  const [, month, date] = day.split("-").map(Number);
  return `${month}月${date}日`;
}

// books: 参考書を選んで取り組む通常の口頭試問 / daily: 前日の口頭試問を復習するデイリーテスト
export function OralExamRunner({ mode }: { mode: "books" | "daily" }) {
  const [books, setBooks] = useState<OralExamBook[]>([]);
  const [selectedBookId, setSelectedBookId] = useState<string>("");
  const [filterOptions, setFilterOptions] = useState<Record<string, OralExamFilterOptions>>({});
  const [questionOrder, setQuestionOrder] = useState<"random" | "sequential">("random");
  const [filters, setFilters] = useState({
    pageStart: "",
    pageEnd: "",
    questionStart: "",
    questionEnd: "",
    chapterStart: "",
    chapterEnd: "",
    typeStart: "",
    typeEnd: "",
  });
  // 絞り込み方。1つ選ぶと、その選択欄だけを出す。
  const [filterMode, setFilterMode] = useState<FilterMode>("all");
  const [stage, setStage] = useState<Stage>("loading");
  const [dailySource, setDailySource] = useState<DailySource | null>(null);
  const [dailySelected, setDailySelected] = useState<Set<string>>(new Set());

  const [sessionId, setSessionId] = useState<string | null>(null);
  const [queue, setQueue] = useState<QueueQuestion[]>([]);
  const [currentIndex, setCurrentIndex] = useState(0);
  const currentQuestion = queue[currentIndex] ?? null;

  const [activeMode, setActiveMode] = useState<OralExamInputMode>("keyboard");
  const [answerText, setAnswerText] = useState("");
  const [voiceUnsupported, setVoiceUnsupported] = useState(false);
  const [isRecording, setIsRecording] = useState(false);
  const [interimTranscript, setInterimTranscript] = useState("");
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const stopNativeSpeechRef = useRef<(() => void) | null>(null);

  const handwritingRef = useRef<HandwritingPadHandle | null>(null);
  const [hasDrawing, setHasDrawing] = useState(false);

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [result, setResult] = useState<AttemptResult | null>(null);
  const [sessionLog, setSessionLog] = useState<AttemptResult[]>([]);
  const [recentHistory, setRecentHistory] = useState<OralExamAttempt[]>([]);
  const [historyLimit, setHistoryLimit] = useState(10);
  const [historyHasMore, setHistoryHasMore] = useState(false);
  const [isLoadingMoreHistory, setIsLoadingMoreHistory] = useState(false);
  const [expandedAttempts, setExpandedAttempts] = useState<Set<string>>(new Set());

  const [correctionOpen, setCorrectionOpen] = useState(false);
  const [correctionText, setCorrectionText] = useState("");
  const [isCorrecting, setIsCorrecting] = useState(false);

  const [flagOpen, setFlagOpen] = useState(false);
  const [flagComment, setFlagComment] = useState("");
  const [isFlagging, setIsFlagging] = useState(false);
  const [flagDone, setFlagDone] = useState(false);

  // 反応時間の計測。読み上げを聞いている時間は含めず、読み上げ終了（readEnd）から数える。
  // 覚えているかを問う問題は「答え始めた瞬間（firstInput）」まで、解く問題は「回答送信」までを測る。
  const revealTimeRef = useRef<number>(0);
  const readEndTimeRef = useRef<number | null>(null);
  const firstInputTimeRef = useRef<number | null>(null);

  function presentQuestion(question: QueueQuestion) {
    revealTimeRef.current = performance.now();
    readEndTimeRef.current = null;
    firstInputTimeRef.current = null;
    speak(question.speechText || stripUnderline(question.prompt), () => {
      if (readEndTimeRef.current === null) readEndTimeRef.current = performance.now();
    });
  }

  function markFirstInput() {
    if (firstInputTimeRef.current === null) firstInputTimeRef.current = performance.now();
  }

  function measureResponseTimeMs(kind: OralExamQuestionKind): number {
    const now = performance.now();
    const start = readEndTimeRef.current ?? revealTimeRef.current;
    const end = kind === "recall" ? (firstInputTimeRef.current ?? now) : now;
    return Math.max(0, Math.round(end - start));
  }

  const loadHistory = useCallback((limit: number) => {
    return fetch(`/api/oral-exam/history?limit=${limit}`)
      .then((res) => res.json())
      .then((data: { attempts: OralExamAttempt[] }) => {
        const list = data.attempts ?? [];
        setRecentHistory(list);
        setHistoryHasMore(list.length >= limit);
      })
      .catch(() => setRecentHistory([]));
  }, []);

  async function loadMoreHistory() {
    setIsLoadingMoreHistory(true);
    const nextLimit = historyLimit + 10;
    await loadHistory(nextLimit);
    setHistoryLimit(nextLimit);
    setIsLoadingMoreHistory(false);
  }

  function toggleHistoryExpanded(id: string) {
    setExpandedAttempts((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }

  useEffect(() => {
    if (mode === "daily") {
      fetch("/api/daily-test")
        .then((res) => res.json())
        .then((data: { source: DailySource | null }) => {
          setDailySource(data.source ?? null);
          setStage(data.source ? "idle" : "no-books");
        })
        .catch(() => setStage("no-books"));
      loadHistory(historyLimit);
      return;
    }
    fetch("/api/oral-exam/books")
      .then((res) => res.json())
      .then((data: { books: OralExamBook[]; filterOptions?: Record<string, OralExamFilterOptions> }) => {
        const list = data.books ?? [];
        setBooks(list);
        setFilterOptions(data.filterOptions ?? {});
        if (list.length > 0) {
          setSelectedBookId(list[0].id);
          setStage("idle");
        } else {
          setStage("no-books");
        }
      })
      .catch(() => setStage("no-books"));

    loadHistory(historyLimit);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    return () => {
      recognitionRef.current?.stop();
      stopNativeSpeechRef.current?.();
      if (typeof window !== "undefined") window.speechSynthesis?.cancel();
    };
  }, []);

  function resetAnswerState() {
    setAnswerText("");
    setInterimTranscript("");
    setErrorMessage(null);
    setResult(null);
    setCorrectionOpen(false);
    setFlagOpen(false);
    setFlagComment("");
    setIsFlagging(false);
    setFlagDone(false);
    if (isRecording) stopRecording();
    handwritingRef.current?.clear();
    // 回答欄が表示されていないときは clear() が届かないので、ここでも戻す。
    setHasDrawing(false);
  }

  // AIが読み間違えた手書きの文字を直し、直した内容で採点し直す
  async function submitCorrection() {
    if (!result || isCorrecting || !correctionText.trim()) return;
    setIsCorrecting(true);
    setErrorMessage(null);
    try {
      const res = await fetch("/api/oral-exam/attempt/correct", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ attemptId: result.attempt.id, correctedText: correctionText }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(data?.error ?? "読み取りの修正に失敗しました。");
      }
      const data: { attempt: OralExamAttempt; source: "claude" | "demo"; mastery: AttemptResult["mastery"] } = await res.json();
      const updated: AttemptResult = { ...result, attempt: data.attempt, source: data.source, mastery: data.mastery };
      setResult(updated);
      setSessionLog((prev) => prev.map((entry) => (entry.attempt.id === data.attempt.id ? updated : entry)));
      setCorrectionOpen(false);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "読み取りの修正に失敗しました。");
    } finally {
      setIsCorrecting(false);
    }
  }

  async function submitFlag() {
    if (!currentQuestion || isFlagging) return;
    setIsFlagging(true);
    try {
      await fetch(`/api/oral-exam/questions/${currentQuestion.id}/flag`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ comment: flagComment.trim() || undefined }),
      });
      setFlagDone(true);
      setFlagOpen(false);
    } catch {
      setErrorMessage("報告の送信に失敗しました。時間をおいて再度お試しください。");
    } finally {
      setIsFlagging(false);
    }
  }

  async function startNativeRecording() {
    setVoiceUnsupported(false);
    setIsRecording(true);
    const stop = await startNativeSpeech({
      onPartial: (text) => setInterimTranscript(text),
      onFinal: (text) => {
        setAnswerText((prev) => `${prev}${text}`);
        setInterimTranscript("");
      },
      onEnd: () => {
        stopNativeSpeechRef.current = null;
        setIsRecording(false);
        setInterimTranscript("");
      },
    });
    if (!stop) {
      setIsRecording(false);
      setVoiceUnsupported(true);
      return;
    }
    stopNativeSpeechRef.current = stop;
  }

  function startRecording() {
    markFirstInput();
    if (isNativeApp()) {
      void startNativeRecording();
      return;
    }
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) {
      setVoiceUnsupported(true);
      return;
    }
    setVoiceUnsupported(false);
    const recognition = new Ctor();
    recognition.lang = "ja-JP";
    recognition.continuous = true;
    recognition.interimResults = true;

    recognition.onresult = (event) => {
      let finalChunk = "";
      let interimChunk = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        if (result.isFinal) {
          finalChunk += result[0].transcript;
        } else {
          interimChunk += result[0].transcript;
        }
      }
      if (finalChunk) {
        setAnswerText((prev) => `${prev}${finalChunk}`);
      }
      setInterimTranscript(interimChunk);
    };
    recognition.onerror = () => setIsRecording(false);
    recognition.onend = () => {
      setIsRecording(false);
      setInterimTranscript("");
    };

    recognitionRef.current = recognition;
    recognition.start();
    setIsRecording(true);
  }

  function stopRecording() {
    recognitionRef.current?.stop();
    // アプリでは確定した認識結果が届いた時点（onEnd）で録音中の表示を消す
    if (stopNativeSpeechRef.current) {
      stopNativeSpeechRef.current();
      return;
    }
    setIsRecording(false);
  }

  async function startSession() {
    if (!selectedBookId) return;
    setStage("loading");
    setSessionLog([]);
    try {
      const res = await fetch("/api/oral-exam/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          bookId: selectedBookId,
          order: questionOrder,
          filters: {
            pageStart: filters.pageStart ? Number(filters.pageStart) : undefined,
            pageEnd: filters.pageEnd ? Number(filters.pageEnd) : undefined,
            questionStart: filters.questionStart ? Number(filters.questionStart) : undefined,
            questionEnd: filters.questionEnd ? Number(filters.questionEnd) : undefined,
            chapters: chapterRange(filterOptions[selectedBookId]?.chapters ?? [], filters.chapterStart, filters.chapterEnd),
            problemTypes: chapterRange(filterOptions[selectedBookId]?.types ?? [], filters.typeStart, filters.typeEnd),
          },
        }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(data?.error ?? "口頭試問を開始できませんでした。");
      }
      const data: { session: { id: string }; queue: QueueQuestion[] } = await res.json();
      setSessionId(data.session.id);
      setQueue(data.queue);
      setCurrentIndex(0);
      resetAnswerState();

      if (data.queue.length === 0) {
        setStage("all-clear");
        return;
      }
      presentQuestion(data.queue[0]);
      setStage("active");
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "開始に失敗しました。時間をおいて再度お試しください。");
      setStage("idle");
    }
  }

  function toggleDailySelected(id: string) {
    setDailySelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else if (next.size < DAILY_MAX_QUESTIONS) {
        next.add(id);
      }
      return next;
    });
  }

  async function startDailySession(startMode: "random" | "select") {
    setStage("loading");
    setSessionLog([]);
    setErrorMessage(null);
    try {
      const res = await fetch("/api/daily-test/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: startMode,
          questionIds: startMode === "select" ? [...dailySelected] : undefined,
        }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(data?.error ?? "デイリーテストを開始できませんでした。");
      }
      const data: { session: { id: string }; queue: QueueQuestion[] } = await res.json();
      setSessionId(data.session.id);
      setQueue(data.queue);
      setCurrentIndex(0);
      resetAnswerState();
      if (data.queue.length === 0) {
        setStage("all-clear");
        return;
      }
      presentQuestion(data.queue[0]);
      setStage("active");
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "開始に失敗しました。時間をおいて再度お試しください。");
      setStage("idle");
    }
  }

  const canSubmit =
    activeMode === "handwriting" ? hasDrawing : answerText.trim().length > 0;

  async function handleSubmit() {
    if (!canSubmit || isSubmitting || !currentQuestion || !sessionId) return;

    setIsSubmitting(true);
    setErrorMessage(null);

    const responseTimeMs = measureResponseTimeMs(currentQuestion.kind);
    const answerImageDataUrl =
      activeMode === "handwriting" ? handwritingRef.current?.exportImage() : undefined;

    try {
      const res = await fetch("/api/oral-exam/attempt", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId,
          questionId: currentQuestion.id,
          answerText: activeMode === "handwriting" ? "" : answerText,
          answerImageDataUrl,
          inputMode: activeMode,
          responseTimeMs,
        }),
      });

      if (!res.ok) throw new Error("採点の取得に失敗しました。");

      const data: AttemptResult = await res.json();
      setResult(data);
      setSessionLog((prev) => [...prev, data]);
      setStage("feedback");
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "採点の取得に失敗しました。時間をおいて再度お試しください。");
    } finally {
      setIsSubmitting(false);
    }
  }

  function goToNext() {
    const nextIndex = currentIndex + 1;
    if (nextIndex >= queue.length) {
      setStage("complete");
      return;
    }
    setCurrentIndex(nextIndex);
    resetAnswerState();
    presentQuestion(queue[nextIndex]);
    setStage("active");
  }

  const selectedBook = books.find((b) => b.id === selectedBookId) ?? null;
  const selectedFilterOptions = filterOptions[selectedBookId];
  const hasProblemTypes = Object.keys(selectedFilterOptions?.typeNumbers ?? {}).length > 0;
  const typesNeedChapter = selectedFilterOptions?.typesNeedChapter ?? false;
  // 章・種類の範囲（未指定なら全部）。番号の選択肢は、この範囲に実在する番号だけにする。
  const selectedChapters = chapterRange(selectedFilterOptions?.chapters ?? [], filters.chapterStart, filters.chapterEnd) ?? selectedFilterOptions?.chapters ?? [];
  const selectedTypes = chapterRange(selectedFilterOptions?.types ?? [], filters.typeStart, filters.typeEnd) ?? selectedFilterOptions?.types ?? [];
  const onlyPageTypes = hasProblemTypes && selectedTypes.length > 0 && selectedTypes.every((type) => type === "赤文字");
  const numberOptions: number[] = !selectedFilterOptions
    ? []
    : !hasProblemTypes
      ? selectedFilterOptions.problemNumbers.length > 0
        ? selectedFilterOptions.problemNumbers
        : Array.from({ length: selectedFilterOptions.questionCount }, (_, index) => index + 1)
      : [
          ...new Set(
            typesNeedChapter
              ? selectedChapters.flatMap((chapter) => selectedTypes.flatMap((type) => selectedFilterOptions.chapterTypes[chapter]?.[type] ?? []))
              : selectedTypes.flatMap((type) => selectedFilterOptions.typeNumbers[type] ?? []),
          ),
        ].sort((a, b) => a - b);
  // この参考書で使える絞り込み方（データがあるものだけ）
  const filterModes: { value: FilterMode; label: string }[] = [
    { value: "all", label: "全部" },
    ...(selectedFilterOptions && selectedFilterOptions.chapters.length > 0 ? [{ value: "chapter" as const, label: "章" }] : []),
    ...(selectedFilterOptions && hasProblemTypes ? [{ value: "type" as const, label: typesNeedChapter ? "種類" : "科目" }] : []),
    ...(selectedFilterOptions && selectedFilterOptions.pages.length > 0 ? [{ value: "page" as const, label: "ページ" }] : []),
    ...(selectedFilterOptions && selectedFilterOptions.questionCount > 0 && numberOptions.length > 0
      ? [{ value: "number" as const, label: onlyPageTypes ? "ページ番号" : "問題番号" }]
      : []),
  ];

  function changeFilterMode(mode: FilterMode) {
    setFilterMode(mode);
    setFilters({ pageStart: "", pageEnd: "", questionStart: "", questionEnd: "", chapterStart: "", chapterEnd: "", typeStart: "", typeEnd: "" });
  }

  const correctCount = sessionLog.filter((r) => r.attempt.isCorrect).length;

  return (
    <div className="flex flex-col gap-8">
      <section>
        <p className="text-eyebrow tracking-[0.04em] text-gold-400/90">
          {mode === "daily" ? "毎日の復習" : "音声で答える口頭試問"}
        </p>
        <h1 className="mt-2.5 text-h1 text-ivory-100">{mode === "daily" ? "デイリーテスト" : "口頭試問"}</h1>
        <p className="mt-2 text-body-sm text-slate-400">
          {mode === "daily"
            ? "前日にやった口頭試問の復習です。間違えた問題と時間がかかった問題を優先して出題します。答え方は口頭試問と同じで、音声・手書き・キーボードのいずれかで回答してください。"
            : "参考書を1冊極めるための一問一答ドリルです。音声で問題が読み上げられます。答えられたら音声・手書き・キーボードのいずれかで回答してください。反応時間も記録し、無意識に答えられるレベルまで定着したかを追跡します。"}
        </p>
      </section>

      {stage === "loading" && (
        <div className="flex items-center justify-center py-16">
          <Loader2 className="size-6 animate-spin text-gold-400" strokeWidth={1.75} />
        </div>
      )}

      {stage === "no-books" && (
        <section className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-border bg-card py-16 text-center">
          <BookOpen className="size-6 text-slate-500" strokeWidth={1.5} />
          <p className="text-body-sm text-slate-400">
            {mode === "daily"
              ? "復習できる口頭試問の記録がまだありません。先に口頭試問に取り組むと、翌日からデイリーテストに挑戦できます。"
              : "まだ参考書が割り当てられていません。担当講師が教材を準備するまでお待ちください。"}
          </p>
        </section>
      )}

      {stage !== "loading" && stage !== "no-books" && (mode === "daily" || books.length > 0) && (
        <section className="rounded-xl border border-border bg-card p-6 shadow-panel">
          {mode === "daily" && dailySource && (stage === "idle" || stage === "complete" || stage === "all-clear") && (
            <div>
              <p className="text-body-sm text-ivory-100">
                {dailySource.isYesterday ? "昨日" : `直近（${formatDay(dailySource.day)}）`}
                に取り組んだ{dailySource.candidates.length}問から出題します。
              </p>
              <Button
                type="button"
                onClick={() => startDailySession("random")}
                className="mt-4 h-11 w-full gap-1.5 bg-gold-500 px-5 text-body-sm font-medium text-white shadow-gold-glow hover:bg-gold-400 sm:w-auto"
              >
                <Shuffle className="size-4" />
                おまかせで始める（最大{DAILY_MAX_QUESTIONS}問）
              </Button>
              <p className="mt-2 text-caption text-slate-500">
                間違えた問題 → 時間がかかった問題 → 正解した問題の順に集め、出す順番はランダムです。
              </p>

              <div className="mt-6 border-t border-border pt-5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="flex items-center gap-1.5 text-caption text-slate-400">
                    <ListChecks className="size-4" strokeWidth={1.75} />
                    復習する問題を自分で選ぶ（最大{DAILY_MAX_QUESTIONS}問）
                  </p>
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={dailySelected.size === 0}
                    onClick={() => startDailySession("select")}
                    className="h-10 px-4 text-body-sm"
                  >
                    選んだ{dailySelected.size}問で始める
                  </Button>
                </div>
                <ul className="mt-3 flex flex-col gap-2">
                  {dailySource.candidates.map((candidate) => {
                    const checked = dailySelected.has(candidate.id);
                    const disabled = !checked && dailySelected.size >= DAILY_MAX_QUESTIONS;
                    return (
                      <li key={candidate.id}>
                        <button
                          type="button"
                          aria-pressed={checked}
                          disabled={disabled}
                          onClick={() => toggleDailySelected(candidate.id)}
                          className={`flex w-full items-start gap-3 rounded-lg border p-3 text-left transition-colors disabled:opacity-40 ${
                            checked ? "border-gold-500/50 bg-gold-500/[0.08]" : "border-border bg-navy-800/60"
                          }`}
                        >
                          <span
                            className={`mt-0.5 flex size-5 shrink-0 items-center justify-center rounded border ${
                              checked ? "border-gold-400 bg-gold-500 text-white" : "border-slate-500"
                            }`}
                          >
                            {checked && <CheckCircle2 className="size-3.5" strokeWidth={2.5} />}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="flex flex-wrap items-center gap-2 text-caption text-slate-500">
                              <span
                                className={
                                  candidate.reason === "incorrect"
                                    ? "text-crimson-500"
                                    : candidate.reason === "slow"
                                      ? "text-amber-300"
                                      : "text-sage-500"
                                }
                              >
                                {DAILY_REASON_LABEL[candidate.reason]}
                              </span>
                              <span className="truncate">
                                {candidate.bookTitle}
                                {candidate.problemNumber !== null
                                  ? ` ・ ${candidate.problemType ? `${candidate.problemType} ` : "問題 "}${candidate.problemNumber}${candidate.problemType === "赤文字" ? "ページ" : ""}${candidate.subLabel ? ` ${candidate.subLabel}` : ""}`
                                  : ""}
                              </span>
                            </span>
                            <span className="mt-1 line-clamp-2 block break-words text-body-sm text-ivory-200 [overflow-wrap:anywhere]">{stripUnderline(candidate.prompt)}</span>
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </div>
            </div>
          )}

          {mode === "books" && (<>
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div className="flex flex-col gap-1.5">
              <span className="text-caption text-slate-400">参考書を選ぶ</span>
              <Select
                value={selectedBookId}
                onValueChange={(v) => {
                  setSelectedBookId(v as string);
                  changeFilterMode("all");
                  setStage("idle");
                }}
              >
                <SelectTrigger className="h-10 w-72 max-w-full">
                  <SelectValue placeholder="参考書を選択">
                    {() => books.find((b) => b.id === selectedBookId)?.title ?? "参考書を選択"}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {books.map((b) => (
                    <SelectItem key={b.id} value={b.id}>
                      {b.title}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {selectedBook && (
                <span className="text-caption text-slate-500">
                  全{selectedBook.questionCount}問
                  {selectedBook.subject ? `・${selectedBook.subject}` : ""}
                </span>
              )}
            </div>

            {(stage === "idle" || stage === "complete" || stage === "all-clear") && (
              <Button
                type="button"
                onClick={startSession}
                className="h-10 gap-1.5 bg-gold-500 px-5 text-body-sm font-medium text-white shadow-gold-glow hover:bg-gold-400"
              >
                <Play className="size-4" />
                {stage === "idle" ? "口頭試問を始める" : "もう一度取り組む"}
              </Button>
            )}
          </div>

          <div className="mt-5 border-t border-border pt-5">
            <p className="text-caption text-slate-400">出題範囲</p>
            <div className="mt-2 flex flex-col gap-4">
              {/* 絞り込み方を1つ選ぶと、その参考書の章・種類・ページ・番号から選べる */}
              <div className="flex flex-col gap-1.5">
                <span className="text-caption text-slate-500">絞り込み方</span>
                <div className="flex flex-wrap gap-2">
                  {filterModes.map((mode) => (
                    <button
                      key={mode.value}
                      type="button"
                      onClick={() => changeFilterMode(mode.value)}
                      className={`h-9 rounded-md border px-4 text-body-sm ${filterMode === mode.value ? "border-gold-500 bg-gold-500/10 text-gold-400" : "border-border text-slate-400"}`}
                    >
                      {mode.label}
                    </button>
                  ))}
                </div>
              </div>
              {filterMode === "all" && (
                <p className="text-body-sm text-slate-400">この参考書のすべての問題から出題します。</p>
              )}
              {filterMode === "chapter" && selectedFilterOptions && (
                <RangeSelect
                  label="章"
                  allLabel="すべての章"
                  options={selectedFilterOptions.chapters.map((chapter) => ({ value: chapter, label: chapter }))}
                  start={filters.chapterStart}
                  end={filters.chapterEnd}
                  onChange={(chapterStart, chapterEnd) => setFilters((current) => ({ ...current, chapterStart, chapterEnd }))}
                />
              )}
              {filterMode === "type" && selectedFilterOptions && (
                <RangeSelect
                  label={typesNeedChapter ? "種類" : "科目"}
                  allLabel={typesNeedChapter ? "すべての種類" : "すべての科目"}
                  options={selectedFilterOptions.types.map((type) => ({ value: type, label: type }))}
                  start={filters.typeStart}
                  end={filters.typeEnd}
                  onChange={(typeStart, typeEnd) => setFilters((current) => ({ ...current, typeStart, typeEnd }))}
                />
              )}
              {filterMode === "page" && selectedFilterOptions && (
                <RangeSelect
                  label="ページ"
                  allLabel="全ページ"
                  options={selectedFilterOptions.pages.map((page) => ({ value: String(page), label: `p.${page}` }))}
                  start={filters.pageStart}
                  end={filters.pageEnd}
                  onChange={(pageStart, pageEnd) => setFilters((current) => ({ ...current, pageStart, pageEnd }))}
                />
              )}
              {filterMode === "number" && (
                <RangeSelect
                  label={onlyPageTypes ? "ページ番号" : "問題番号"}
                  allLabel={onlyPageTypes ? "全ページ" : "全問題"}
                  options={numberOptions.map((number) => ({ value: String(number), label: onlyPageTypes ? `p.${number}` : `問${number}` }))}
                  start={filters.questionStart}
                  end={filters.questionEnd}
                  onChange={(questionStart, questionEnd) => setFilters((current) => ({ ...current, questionStart, questionEnd }))}
                />
              )}
            </div>
            <div className="mt-4 flex flex-col gap-1.5">
              <span className="text-caption text-slate-400">出題順</span>
              <div className="flex gap-2">
                {([["sequential", "順番通り"], ["random", "ランダム"]] as const).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    onClick={() => setQuestionOrder(value)}
                    className={`h-9 rounded-md border px-4 text-body-sm ${questionOrder === value ? "border-gold-500 bg-gold-500/10 text-gold-400" : "border-border text-slate-400"}`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          </>)}

          {errorMessage && stage === "idle" && (
            <p className="mt-3 text-caption text-crimson-500">{errorMessage}</p>
          )}

          {stage === "all-clear" && (
            <div className="mt-5 flex flex-col items-center gap-2 rounded-lg border border-sage-500/25 bg-sage-500/[0.06] py-10 text-center">
              <CheckCircle2 className="size-6 text-sage-500" strokeWidth={1.75} />
              <p className="text-body-sm text-slate-200">
                今は復習が必要な問題がありません。よく定着しています。
              </p>
            </div>
          )}

          {stage === "complete" && (
            <div className="mt-5 flex flex-col items-center gap-2 rounded-lg border border-gold-500/25 bg-gold-500/[0.06] py-10 text-center">
              <CheckCircle2 className="size-6 text-gold-400" strokeWidth={1.75} />
              <p className="text-body font-medium text-ivory-100">
                今回のセットが終了しました（正解 {correctCount} / {sessionLog.length}）
              </p>
              <p className="text-caption text-slate-400">
                次回は間隔を空けて、まだ定着していない問題から出題されます。
              </p>
            </div>
          )}

          {(stage === "active" || stage === "feedback") && currentQuestion && (
            <div className="mt-5">
              <div className="flex items-center justify-between gap-2 text-caption text-slate-500">
                <span>
                  {currentIndex + 1} / {queue.length} 問
                </span>
                <span>
                  現在の習熟度:{" "}
                  <span className="font-medium text-gold-400">
                    {masteryLevelLabel(currentQuestion.mastery?.level ?? 0)}
                  </span>
                </span>
              </div>

              <div className="mt-3 rounded-lg border border-border bg-navy-800/60 p-4">
                {/* 章名が長くても枠からはみ出さないよう、バッジは省略表示にしてボタンは折り返す */}
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="outline" className="min-w-0 max-w-full shrink" title={currentQuestion.category || "総合"}>
                    <span className="truncate">{currentQuestion.category || "総合"}</span>
                  </Badge>
                  {currentQuestion.problemNumber !== null && (
                    <span className="whitespace-nowrap text-caption text-slate-400">
                      {currentQuestion.problemType ? `${currentQuestion.problemType} ` : "問題 "}{currentQuestion.problemNumber}{currentQuestion.problemType === "赤文字" ? "ページ" : ""}
                      {currentQuestion.subLabel ? ` ${currentQuestion.subLabel}` : ""}
                    </span>
                  )}
                  <div className="ml-auto flex shrink-0 items-center gap-1.5">
                    {!flagDone && (
                      <Button
                        type="button"
                        variant="secondary"
                        onClick={() => setFlagOpen((v) => !v)}
                        className="h-8 gap-1.5 px-2.5 text-caption text-amber-300"
                      >
                        <TriangleAlert className="size-3.5" strokeWidth={1.75} />
                        この問題はおかしい
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="secondary"
                      onClick={() => speak(currentQuestion.speechText || stripUnderline(currentQuestion.prompt))}
                      className="h-8 gap-1.5 px-2.5 text-caption"
                    >
                      <Volume2 className="size-3.5" strokeWidth={1.75} />
                      読み上げ
                    </Button>
                  </div>
                </div>
                <p className="mt-2 break-words text-body leading-relaxed text-ivory-100 [overflow-wrap:anywhere]">
                  <UnderlinedText text={currentQuestion.prompt} />
                </p>
                {currentQuestion.figures && currentQuestion.figures.length > 0 && (
                  <div className="mt-3 space-y-2">
                    {currentQuestion.figures.map((figure) => (
                      // 参考書の図。白い紙面のまま見せ、タップで原寸を開けるようにする
                      <a
                        key={figure}
                        href={`/api/oral-exam/figures/${figure}`}
                        target="_blank"
                        rel="noreferrer"
                        className="block overflow-hidden rounded-md bg-white p-2"
                      >
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img
                          src={`/api/oral-exam/figures/${figure}`}
                          alt="問題の図"
                          className="mx-auto max-h-80 w-auto max-w-full object-contain"
                        />
                      </a>
                    ))}
                  </div>
                )}

                {flagOpen && !flagDone && (
                  <div className="mt-3 rounded-lg border border-amber-400/20 bg-amber-400/5 p-3">
                    <p className="text-caption text-amber-300">
                      この問題を講師に報告します。報告すると、この問題は今後出題されなくなります。
                    </p>
                    <Textarea
                      value={flagComment}
                      onChange={(event) => setFlagComment(event.target.value)}
                      placeholder="どこがおかしいか（任意）"
                      className="mt-2 min-h-16 text-body-sm"
                    />
                    <div className="mt-2 flex justify-end gap-2">
                      <Button
                        type="button"
                        variant="ghost"
                        onClick={() => setFlagOpen(false)}
                        className="h-8 px-3 text-caption"
                      >
                        キャンセル
                      </Button>
                      <Button
                        type="button"
                        onClick={submitFlag}
                        disabled={isFlagging}
                        className="h-8 px-3 text-caption"
                      >
                        {isFlagging ? (
                          <Loader2 className="size-3.5 animate-spin" strokeWidth={1.75} />
                        ) : (
                          "報告する"
                        )}
                      </Button>
                    </div>
                  </div>
                )}

                {flagDone && (
                  <p className="mt-3 flex items-center gap-1.5 text-caption text-amber-300">
                    <CheckCircle2 className="size-3.5" strokeWidth={1.75} />
                    報告しました。この問題は今後出題されません。
                  </p>
                )}
              </div>

              {stage === "active" && (
                <>
                  <Separator className="my-5" />

                  <Tabs
                    value={activeMode}
                    onValueChange={(value) => {
                      if (isRecording) stopRecording();
                      setActiveMode(value as OralExamInputMode);
                    }}
                  >
                    <TabsList className="mb-4 grid w-full grid-cols-3">
                      <TabsTrigger value="keyboard" className="gap-1 px-1 text-xs sm:text-sm">
                        <Keyboard className="size-3.5" strokeWidth={1.75} />
                        キーボード
                      </TabsTrigger>
                      <TabsTrigger value="voice" className="gap-1 px-1 text-xs sm:text-sm">
                        <Mic className="size-3.5" strokeWidth={1.75} />
                        音声入力
                      </TabsTrigger>
                      <TabsTrigger value="handwriting" className="gap-1 px-1 text-xs sm:text-sm">
                        <PenLine className="size-3.5" strokeWidth={1.75} />
                        手書き
                      </TabsTrigger>
                    </TabsList>

                    <TabsContent value="keyboard">
                      <Textarea
                        value={answerText}
                        onChange={(e) => {
                          markFirstInput();
                          setAnswerText(e.target.value);
                        }}
                        placeholder="回答をキーボードで入力してください。"
                        rows={5}
                        className="resize-none"
                      />
                    </TabsContent>

                    <TabsContent value="voice">
                      <div className="flex flex-col gap-3">
                        <div className="flex items-center gap-3">
                          <Button
                            type="button"
                            variant={isRecording ? "destructive" : "secondary"}
                            onClick={isRecording ? stopRecording : startRecording}
                            className="h-10 gap-1.5 px-4"
                          >
                            {isRecording ? (
                              <>
                                <MicOff className="size-4" />
                                録音を終了
                              </>
                            ) : (
                              <>
                                <Mic className="size-4" />
                                録音を開始
                              </>
                            )}
                          </Button>
                          {isRecording && (
                            <span className="inline-flex items-center gap-1.5 text-caption text-gold-400">
                              <span className="size-1.5 animate-pulse rounded-full bg-gold-400" />
                              聞き取り中…
                            </span>
                          )}
                        </div>
                        {voiceUnsupported && (
                          <p className="text-caption text-slate-500">
                            {isNativeApp()
                              ? "音声入力を使うには、iPhoneの「設定」→「滝原塾」でマイクと音声認識を許可してください。"
                              : "お使いのブラウザは音声入力に対応していません。キーボードでの入力をご利用ください。"}
                          </p>
                        )}
                        {interimTranscript && (
                          <p className="text-caption text-slate-500">{interimTranscript}</p>
                        )}
                        <Textarea
                          value={answerText}
                          onChange={(e) => {
                          markFirstInput();
                          setAnswerText(e.target.value);
                        }}
                          placeholder="話した内容がここに文字として入力されます。必要に応じて編集してください。"
                          rows={5}
                          className="resize-none"
                        />
                      </div>
                    </TabsContent>

                    {/* 手書きは他のタブに切り替えても書いた内容が消えないよう、常にマウントしておく */}
                    <TabsContent value="handwriting" keepMounted>
                      <HandwritingPad
                        ref={handwritingRef}
                        prompt={stripUnderline(currentQuestion.prompt)}
                        onFirstInput={markFirstInput}
                        onInkChange={setHasDrawing}
                      />
                    </TabsContent>
                  </Tabs>

                  {errorMessage && (
                    <p className="mt-3 text-caption text-crimson-500">{errorMessage}</p>
                  )}

                  <Button
                    type="button"
                    disabled={!canSubmit || isSubmitting}
                    onClick={handleSubmit}
                    className="mt-5 h-11 w-full bg-gold-500 text-body font-medium text-white shadow-gold-glow transition-all duration-400 ease-luxury hover:bg-gold-400 disabled:opacity-60 sm:w-auto sm:px-6"
                  >
                    {isSubmitting ? (
                      <>
                        <Loader2 className="size-4 animate-spin" />
                        採点しています…
                      </>
                    ) : (
                      <>
                        <Send className="size-4" />
                        回答する
                      </>
                    )}
                  </Button>
                </>
              )}

              {stage === "feedback" && result && (
                <div className="mt-5 flex flex-col gap-4">
                  <div
                    className={
                      result.attempt.isCorrect
                        ? "flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-sage-500/25 bg-sage-500/[0.08] px-4 py-3"
                        : "flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-crimson-500/25 bg-crimson-500/[0.08] px-4 py-3"
                    }
                  >
                    {result.attempt.isCorrect ? (
                      <CheckCircle2 className="size-4 text-sage-500" strokeWidth={1.75} />
                    ) : (
                      <XCircle className="size-4 text-crimson-500" strokeWidth={1.75} />
                    )}
                    <span className="text-body-sm font-medium text-ivory-100">
                      {result.attempt.isCorrect ? "正解" : "要復習"}
                    </span>
                    <span className="ml-auto text-caption text-slate-400">
                      反応速度: {result.speed}（{Math.round(result.attempt.responseTimeMs / 100) / 10}秒）
                    </span>
                    <Badge variant="outline">習熟度: {result.mastery.label}</Badge>
                  </div>

                  {result.attempt.inputMode === "handwriting" && (
                    <div className="rounded-lg border border-border bg-navy-800/60 px-3.5 py-2.5 text-body-sm text-slate-300">
                      {!correctionOpen ? (
                        <>
                          <p>
                            <span className="text-slate-500">
                              {result.attempt.transcriptionCorrected ? "あなたが直した文字: " : "読み取り結果: "}
                            </span>
                            {result.attempt.answerText || "（読み取れませんでした）"}
                          </p>
                          <button
                            type="button"
                            onClick={() => {
                              setCorrectionText(result.attempt.answerText);
                              setCorrectionOpen(true);
                            }}
                            className="mt-1.5 text-caption text-gold-400 underline-offset-2 hover:underline"
                          >
                            {result.attempt.transcriptionCorrected ? "もう一度直す" : "字が違って読まれた？ 読み取りを直して採点し直す"}
                          </button>
                        </>
                      ) : (
                        <div className="flex flex-col gap-2">
                          <p className="text-caption text-slate-400">
                            自分が書いた内容に直してください。直した内容で採点し直し、次回からあなたの字を読み取るときの参考にします。
                          </p>
                          <Textarea
                            value={correctionText}
                            onChange={(event) => setCorrectionText(event.target.value)}
                            className="min-h-16 text-body-sm"
                          />
                          <div className="flex justify-end gap-2">
                            <Button
                              type="button"
                              variant="ghost"
                              onClick={() => setCorrectionOpen(false)}
                              className="h-9 px-3 text-caption"
                            >
                              キャンセル
                            </Button>
                            <Button
                              type="button"
                              onClick={submitCorrection}
                              disabled={isCorrecting || !correctionText.trim()}
                              className="h-9 px-3 text-caption"
                            >
                              {isCorrecting ? <Loader2 className="size-3.5 animate-spin" strokeWidth={1.75} /> : "この内容で採点し直す"}
                            </Button>
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  <p className="break-words text-body leading-relaxed text-ivory-100 [overflow-wrap:anywhere]">
                    {result.attempt.evaluation}
                  </p>

                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <div className="rounded-lg border border-border bg-navy-800/60 p-3.5">
                      <p className="text-eyebrow tracking-[0.04em] text-gold-400/80">
                        良かった点
                      </p>
                      <ul className="mt-2 flex flex-col gap-1.5">
                        {result.attempt.strengths.map((item) => (
                          <li key={item} className="break-words text-body-sm text-slate-200 [overflow-wrap:anywhere]">
                            ・{item}
                          </li>
                        ))}
                      </ul>
                    </div>
                    <div className="rounded-lg border border-border bg-navy-800/60 p-3.5">
                      <p className="text-eyebrow tracking-[0.04em] text-gold-400/80">
                        改善点
                      </p>
                      <ul className="mt-2 flex flex-col gap-1.5">
                        {result.attempt.improvements.map((item) => (
                          <li key={item} className="break-words text-body-sm text-slate-200 [overflow-wrap:anywhere]">
                            ・{item}
                          </li>
                        ))}
                      </ul>
                    </div>
                  </div>

                  {result.source === "demo" && (
                    <span className="text-caption text-slate-500">
                      （デモ採点 — APIキー未設定）
                    </span>
                  )}

                  <Button
                    type="button"
                    onClick={goToNext}
                    className="h-11 w-full gap-1.5 bg-gold-500 text-body font-medium text-white shadow-gold-glow hover:bg-gold-400 sm:w-auto sm:px-6"
                  >
                    {currentIndex + 1 >= queue.length ? "結果を見る" : "次の問題へ"}
                    <ArrowRight className="size-4" />
                  </Button>
                </div>
              )}
            </div>
          )}
        </section>
      )}

      {sessionLog.length > 0 && (
        <section>
          <h2 className="mb-4 text-h2 text-ivory-100">今回の記録</h2>
          <div className="flex flex-col divide-y divide-border rounded-xl border border-border bg-card px-6 shadow-panel">
            {sessionLog.map((r) => (
              <div
                key={r.attempt.id}
                className="flex items-center justify-between gap-3 py-3 first:pt-4 last:pb-4"
              >
                <div className="flex min-w-0 items-center gap-2">
                  {r.attempt.isCorrect ? (
                    <CheckCircle2 className="size-4 shrink-0 text-sage-500" strokeWidth={1.75} />
                  ) : (
                    <XCircle className="size-4 shrink-0 text-crimson-500" strokeWidth={1.75} />
                  )}
                  <p className="truncate text-body-sm text-ivory-200">
                    {r.attempt.questionPrompt}
                  </p>
                </div>
                <span className="shrink-0 text-caption text-slate-500">{r.speed}</span>
              </div>
            ))}
          </div>
        </section>
      )}

      {recentHistory.length > 0 && (
        <section>
          <div className="mb-4 flex items-center gap-2">
            <RotateCcw className="size-4 text-gold-400" strokeWidth={1.75} />
            <h2 className="text-h2 text-ivory-100">これまでの記録</h2>
          </div>
          <div className="flex flex-col divide-y divide-border rounded-xl border border-border bg-card px-6 shadow-panel">
            {recentHistory.map((entry) => {
              const isExpanded = expandedAttempts.has(entry.id);
              return (
                <div key={entry.id} className="py-3 first:pt-4 last:pb-4">
                  <button
                    type="button"
                    onClick={() => toggleHistoryExpanded(entry.id)}
                    className="flex w-full flex-col gap-1 text-left"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="min-w-0 break-words text-caption font-medium tracking-[0.04em] text-gold-400/80 [overflow-wrap:anywhere]">
                        {entry.bookTitle}
                        {entry.problemNumber !== null ? ` ・ 問題 ${entry.problemNumber}${entry.subLabel ? ` ${entry.subLabel}` : ""}` : ""}
                        {entry.category ? ` ・ ${entry.category}` : ""}
                      </span>
                      <div className="flex shrink-0 items-center gap-2">
                        <span className="text-caption text-slate-500">
                          {formatRelativeTimeJa(entry.createdAt)}
                        </span>
                        <ChevronDown
                          className={`size-3.5 text-slate-500 transition-transform ${
                            isExpanded ? "rotate-180" : ""
                          }`}
                          strokeWidth={1.75}
                        />
                      </div>
                    </div>
                    <p
                      className={
                        isExpanded
                          ? "text-body-sm text-ivory-200"
                          : "truncate text-body-sm text-ivory-200"
                      }
                    >
                      {entry.questionPrompt}
                    </p>
                    <div className="flex flex-wrap items-center gap-x-2 text-caption text-slate-500">
                      {entry.isCorrect ? (
                        <span className="text-sage-500">正解</span>
                      ) : (
                        <span className="text-crimson-500">要復習</span>
                      )}
                      <span>習熟度: {masteryLevelLabel(entry.masteryLevel)}</span>
                      {!isExpanded && entry.teacherComment && (
                        <span className="truncate text-gold-400">
                          講師コメント: {entry.teacherComment}
                        </span>
                      )}
                    </div>
                  </button>

                  {isExpanded && (
                    <div className="mt-3 flex flex-col gap-3 rounded-lg border border-border bg-navy-800/60 p-3.5">
                      {entry.answerText && (
                        <p className="break-words text-body-sm text-slate-300 [overflow-wrap:anywhere]">
                          あなたの回答: {entry.answerText}
                        </p>
                      )}
                      {entry.answerImageDataUrl && (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img
                          src={entry.answerImageDataUrl}
                          alt="手書き回答"
                          className="h-28 w-auto rounded-lg border border-border bg-ivory-100"
                        />
                      )}
                      {entry.evaluation && (
                        <p className="break-words text-body-sm leading-relaxed text-ivory-200 [overflow-wrap:anywhere]">
                          {entry.evaluation}
                        </p>
                      )}
                      {(entry.strengths.length > 0 || entry.improvements.length > 0) && (
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                          {entry.strengths.length > 0 && (
                            <div>
                              <p className="text-eyebrow tracking-[0.04em] text-gold-400/80">
                                良かった点
                              </p>
                              <ul className="mt-1.5 flex flex-col gap-1">
                                {entry.strengths.map((item) => (
                                  <li key={item} className="break-words text-caption text-slate-300 [overflow-wrap:anywhere]">
                                    ・{item}
                                  </li>
                                ))}
                              </ul>
                            </div>
                          )}
                          {entry.improvements.length > 0 && (
                            <div>
                              <p className="text-eyebrow tracking-[0.04em] text-gold-400/80">
                                改善点
                              </p>
                              <ul className="mt-1.5 flex flex-col gap-1">
                                {entry.improvements.map((item) => (
                                  <li key={item} className="break-words text-caption text-slate-300 [overflow-wrap:anywhere]">
                                    ・{item}
                                  </li>
                                ))}
                              </ul>
                            </div>
                          )}
                        </div>
                      )}
                      {entry.teacherComment && (
                        <p className="break-words text-caption text-gold-400 [overflow-wrap:anywhere]">
                          講師コメント: {entry.teacherComment}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {historyHasMore && (
            <div className="mt-3 flex justify-center">
              <Button
                type="button"
                variant="secondary"
                onClick={loadMoreHistory}
                disabled={isLoadingMoreHistory}
                className="h-9 px-4 text-caption"
              >
                {isLoadingMoreHistory ? (
                  <Loader2 className="size-3.5 animate-spin" strokeWidth={1.75} />
                ) : (
                  "もっと見る"
                )}
              </Button>
            </div>
          )}
        </section>
      )}

      {errorMessage && stage !== "active" && stage !== "idle" && (
        <div className="flex items-center gap-2 rounded-lg border border-crimson-500/25 bg-crimson-500/[0.06] px-4 py-3">
          <TriangleAlert className="size-4 text-crimson-500" strokeWidth={1.75} />
          <p className="text-body-sm text-slate-300">{errorMessage}</p>
        </div>
      )}
    </div>
  );
}
