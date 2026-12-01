import React, { useMemo } from 'react';
import { ArrowLeft, BookOpen, CheckCircle2, ClipboardCheck, Compass, Clock } from 'lucide-react';
import { usePathweave } from '../../context/PathweaveContext';
import {
  computeStudentAdaptiveRecommendations,
  MIN_QUESTIONS_FOR_ADAPTIVE_EVAL,
} from '../../modules/adaptive/adaptiveEngine';
import { pickLocalized } from '../../modules/i18n/translations';
import { StudentRosterRecord } from '../../types/domain';

interface TeacherStudentProfileViewProps {
  student: StudentRosterRecord;
  onBack: () => void;
}

function formatLanguage(code: StudentRosterRecord['preferredLanguage']): string {
  if (code === 'kn') return 'Kannada';
  if (code === 'hi') return 'Hindi';
  return 'English';
}

export const TeacherStudentProfileView: React.FC<TeacherStudentProfileViewProps> = ({
  student,
  onBack,
}) => {
  const {
    language,
    lessons,
    quizzes,
    allQuestions,
    allQuizAttempts,
    allProgressRecords,
  } = usePathweave();

  const studentAttempts = useMemo(
    () =>
      allQuizAttempts
        .filter((a) => a.studentId === student.id)
        .slice()
        .sort((a, b) => new Date(b.submittedAt).getTime() - new Date(a.submittedAt).getTime()),
    [allQuizAttempts, student.id]
  );

  const studentLessonProgress = useMemo(
    () =>
      allProgressRecords
        .filter((p) => p.studentId === student.id)
        .slice()
        .sort((a, b) => new Date(b.lastViewedAt).getTime() - new Date(a.lastViewedAt).getTime()),
    [allProgressRecords, student.id]
  );

  const { analyses, recommendations } = useMemo(
    () => computeStudentAdaptiveRecommendations(student.id, studentAttempts, allQuestions),
    [allQuestions, student.id, studentAttempts]
  );

  const lessonsById = useMemo(
    () => new Map(lessons.map((lesson) => [lesson.id, lesson])),
    [lessons]
  );
  const quizzesById = useMemo(() => new Map(quizzes.map((quiz) => [quiz.id, quiz])), [quizzes]);

  const completedLessonsCount = studentLessonProgress.filter(
    (p) => p.status === 'completed'
  ).length;
  const inProgressLessonsCount = studentLessonProgress.filter(
    (p) => p.status === 'in_progress'
  ).length;

  const totalCorrect = studentAttempts.reduce((sum, a) => sum + a.score, 0);
  const totalQuestions = studentAttempts.reduce((sum, a) => sum + a.totalQuestions, 0);
  const cumulativeAccuracy =
    totalQuestions > 0 ? Math.round((totalCorrect / totalQuestions) * 100) : null;

  const latestAttempt = studentAttempts[0] ?? null;
  const previousAttempt = studentAttempts.length >= 2 ? studentAttempts[1] : null;
  const chronologicalDelta =
    latestAttempt && previousAttempt
      ? latestAttempt.percentage - previousAttempt.percentage
      : null;

  const latestActivityTimestamp = useMemo(() => {
    const timestamps = [
      ...studentAttempts.map((a) => a.submittedAt),
      ...studentLessonProgress.map((p) => p.completedAt ?? p.lastViewedAt),
    ].filter(Boolean);
    if (timestamps.length === 0) return null;
    return timestamps.sort((a, b) => new Date(b).getTime() - new Date(a).getTime())[0];
  }, [studentAttempts, studentLessonProgress]);

  const showSampleBaseline =
    student.origin === 'sample' &&
    studentAttempts.length === 0 &&
    (student.averageScore > 0 || student.lessonsCompleted > 0 || student.weakTopics.length > 0);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex min-h-[44px] items-center gap-2 rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          Back to Student List
        </button>

        <span className="font-mono text-xs text-slate-500">ID: {student.id}</span>
      </div>

      {/* Student Profile Header */}
      <section className="rounded-xl border border-slate-200 bg-white p-6">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
              <span>Grade {student.grade}</span>
              <span aria-hidden="true">·</span>
              <span>Preferred Language: {formatLanguage(student.preferredLanguage)}</span>
              <span aria-hidden="true">·</span>
              <span>
                {student.origin === 'local' ? 'Local Student (IndexedDB)' : 'Sample Roster Student'}
              </span>
            </div>
            <h2 className="mt-2 text-2xl font-semibold text-slate-900">{student.name}</h2>
            <p className="mt-1 flex items-center gap-1.5 text-xs text-slate-500">
              <Clock className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
              {latestActivityTimestamp
                ? `Last live IndexedDB activity: ${new Date(latestActivityTimestamp).toLocaleString()}`
                : `No live IndexedDB activity recorded yet · Profile timestamp: ${new Date(
                    student.lastActiveAt
                  ).toLocaleDateString()}`}
            </p>
          </div>
        </div>
      </section>

      {/* Live IndexedDB Summary KPIs */}
      <section className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <div className="rounded-xl border border-slate-200 bg-white p-5">
          <div className="text-xs font-medium text-slate-500">Lessons Completed (Live)</div>
          <div className="mt-2 font-mono text-2xl font-semibold text-slate-900 tabular-nums">
            {completedLessonsCount}
          </div>
          {inProgressLessonsCount > 0 && (
            <div className="mt-1 text-xs text-slate-500 tabular-nums">
              {inProgressLessonsCount} in progress
            </div>
          )}
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-5">
          <div className="text-xs font-medium text-slate-500">Quiz Attempts (Live)</div>
          <div className="mt-2 font-mono text-2xl font-semibold text-slate-900 tabular-nums">
            {studentAttempts.length}
          </div>
          {totalQuestions > 0 && (
            <div className="mt-1 font-mono text-xs text-slate-500 tabular-nums">
              {totalCorrect} / {totalQuestions} Qs correct
            </div>
          )}
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-5">
          <div className="text-xs font-medium text-slate-500">Cumulative Quiz Accuracy</div>
          <div className="mt-2 font-mono text-2xl font-semibold text-slate-900 tabular-nums">
            {cumulativeAccuracy !== null ? `${cumulativeAccuracy}%` : '—'}
          </div>
          <div className="mt-1 text-xs text-slate-500">
            {cumulativeAccuracy !== null ? 'Across all saved attempts' : 'No attempts yet'}
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-5">
          <div className="text-xs font-medium text-slate-500">Latest Quiz Score</div>
          <div className="mt-2 font-mono text-2xl font-semibold text-slate-900 tabular-nums">
            {latestAttempt ? `${latestAttempt.percentage}%` : '—'}
          </div>
          {chronologicalDelta !== null && (
            <div
              className={`mt-1 font-mono text-xs font-semibold tabular-nums ${
                chronologicalDelta >= 0 ? 'text-emerald-700' : 'text-amber-800'
              }`}
            >
              {chronologicalDelta >= 0 ? '+' : ''}
              {chronologicalDelta}% vs previous quiz
            </div>
          )}
        </div>
      </section>

      {/* Topic Performance & Adaptive Recommendations */}
      <section className="overflow-hidden rounded-xl border border-slate-200 bg-white">
        <div className="border-b border-slate-200 px-5 py-4">
          <h3 className="flex items-center gap-2 text-base font-semibold text-slate-900">
            <Compass className="h-4 w-4 text-teal-700" aria-hidden="true" />
            Topic Mastery &amp; Adaptive Status (IndexedDB)
          </h3>
          <p className="mt-0.5 text-xs text-slate-500">
            Computed directly from {student.name}&apos;s saved quiz attempts (minimum{' '}
            {MIN_QUESTIONS_FOR_ADAPTIVE_EVAL} questions required to flag weak topics or change
            difficulty).
          </p>
        </div>

        {recommendations.length === 0 ? (
          <div className="p-5 text-sm text-slate-600">
            No live quiz attempts saved in IndexedDB for {student.name} yet.
          </div>
        ) : (
          <div className="divide-y divide-slate-100">
            {recommendations.map((rec) => {
              const analysis = analyses.find((a) => a.topicKey === rec.topicKey);
              return (
                <div key={rec.id} className="p-5 space-y-2">
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold text-slate-900">
                          {pickLocalized(rec.topicLabel, language)}
                        </span>
                        <span className="text-xs text-slate-500">
                          {rec.subjectId === 'math' ? 'Mathematics' : 'Science'}
                        </span>
                        {!rec.meetsMinimumQuestionThreshold ? (
                          <span className="text-xs text-slate-600">
                            · Below {MIN_QUESTIONS_FOR_ADAPTIVE_EVAL} Qs ({rec.questionsAttempted} Q)
                          </span>
                        ) : rec.isWeakTopic ? (
                          <span className="text-xs font-semibold text-amber-800">
                            · Weak Topic (&lt;50% or repeated mistakes)
                          </span>
                        ) : (
                          <span className="text-xs font-medium text-teal-800">· Evaluated</span>
                        )}
                      </div>
                      <div className="mt-1 font-mono text-xs text-slate-500">
                        Difficulty progression: {rec.difficultyProgression.join(' → ')} · Next:{' '}
                        <span className="font-semibold text-slate-800">
                          {rec.recommendedDifficulty}
                        </span>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-4 font-mono text-xs tabular-nums shrink-0">
                      <span className="text-slate-700">
                        {rec.correctAnswers}/{rec.questionsAttempted} Qs
                      </span>
                      <span className="text-slate-700">
                        Cumulative: {rec.cumulativeAccuracyPercent}%
                      </span>
                      <span className="font-semibold text-slate-900">
                        Latest: {rec.recentAccuracyPercent}%
                      </span>
                      {analysis && analysis.improvementDelta !== null && (
                        <span
                          className={`font-semibold ${
                            analysis.improvementDelta >= 0 ? 'text-emerald-700' : 'text-amber-800'
                          }`}
                        >
                          {analysis.improvementDelta >= 0 ? '+' : ''}
                          {analysis.improvementDelta}%
                        </span>
                      )}
                    </div>
                  </div>

                  <p className="rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs leading-relaxed text-slate-700">
                    {pickLocalized(rec.explanation, language)}
                  </p>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Quiz Attempts & Lesson Progress History */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {/* Quiz Attempt History */}
        <section className="overflow-hidden rounded-xl border border-slate-200 bg-white">
          <div className="border-b border-slate-200 px-5 py-4">
            <h3 className="flex items-center gap-2 text-base font-semibold text-slate-900">
              <ClipboardCheck className="h-4 w-4 text-teal-700" aria-hidden="true" />
              Quiz Attempt History ({studentAttempts.length})
            </h3>
            <p className="mt-0.5 text-xs text-slate-500">
              Chronological attempts stored locally in IndexedDB (quizAttempts).
            </p>
          </div>

          {studentAttempts.length === 0 ? (
            <div className="p-5 text-sm text-slate-600">
              No quiz attempts recorded for {student.name} yet.
            </div>
          ) : (
            <div className="divide-y divide-slate-100">
              {studentAttempts.map((attempt) => {
                const matchedQuiz = quizzesById.get(attempt.quizId);
                const firstTopicLabel = attempt.topicResults[0]
                  ? pickLocalized(attempt.topicResults[0].topicLabel, language)
                  : attempt.subjectId === 'math'
                    ? 'Mathematics'
                    : 'Science';
                const quizTitle = matchedQuiz
                  ? pickLocalized(matchedQuiz.title, language)
                  : attempt.mode === 'adaptive_practice'
                    ? `${firstTopicLabel} Adaptive Practice`
                    : `${firstTopicLabel} Quiz`;

                return (
                  <div key={attempt.id} className="px-5 py-4 space-y-1.5">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="text-sm font-medium text-slate-900">{quizTitle}</div>
                        <div className="text-xs text-slate-500 tabular-nums">
                          {attempt.mode === 'adaptive_practice'
                            ? `Adaptive (${attempt.targetDifficulty ?? 'Medium'})`
                            : 'Standard Quiz'}{' '}
                          · {new Date(attempt.submittedAt).toLocaleString()}
                        </div>
                      </div>
                      <div className="text-right font-mono text-xs tabular-nums shrink-0">
                        <div className="text-sm font-semibold text-slate-900">
                          {attempt.percentage}%
                        </div>
                        <div className="text-slate-500">
                          {attempt.score}/{attempt.totalQuestions}
                        </div>
                      </div>
                    </div>

                    {attempt.topicResults.length > 0 && (
                      <div className="text-xs text-slate-600">
                        Topics:{' '}
                        {Array.from(
                          new Set(
                            attempt.topicResults.map((tr) =>
                              pickLocalized(tr.topicLabel, language)
                            )
                          )
                        ).join(', ')}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Lesson Progress History */}
        <section className="overflow-hidden rounded-xl border border-slate-200 bg-white">
          <div className="border-b border-slate-200 px-5 py-4">
            <h3 className="flex items-center gap-2 text-base font-semibold text-slate-900">
              <BookOpen className="h-4 w-4 text-teal-700" aria-hidden="true" />
              Lesson Progress ({studentLessonProgress.length})
            </h3>
            <p className="mt-0.5 text-xs text-slate-500">
              Lessons opened or completed by {student.name} in IndexedDB (progress).
            </p>
          </div>

          {studentLessonProgress.length === 0 ? (
            <div className="p-5 text-sm text-slate-600">
              No lessons started or completed by {student.name} in IndexedDB yet.
            </div>
          ) : (
            <div className="divide-y divide-slate-100">
              {studentLessonProgress.map((prog) => {
                const lesson = lessonsById.get(prog.lessonId);
                return (
                  <div
                    key={`${prog.studentId}::${prog.lessonId}`}
                    className="px-5 py-4 flex items-center justify-between gap-3"
                  >
                    <div className="min-w-0">
                      <div className="truncate text-sm font-medium text-slate-900">
                        {lesson ? pickLocalized(lesson.title, language) : prog.lessonId}
                      </div>
                      <div className="text-xs text-slate-500 tabular-nums">
                        {lesson
                          ? `${lesson.subjectId === 'math' ? 'Mathematics' : 'Science'} · Grade ${lesson.grade}`
                          : 'Removed local lesson'}{' '}
                        ·{' '}
                        {prog.completedAt
                          ? `Completed ${new Date(prog.completedAt).toLocaleString()}`
                          : `Viewed ${new Date(prog.lastViewedAt).toLocaleString()}`}
                      </div>
                    </div>

                    <div className="shrink-0 text-right font-mono text-xs tabular-nums">
                      {prog.status === 'completed' ? (
                        <span className="inline-flex items-center gap-1 font-semibold text-emerald-700">
                          <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                          100%
                        </span>
                      ) : (
                        <span className="font-medium text-slate-700">
                          {prog.completionPercent}%
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>

      {/* Clearly Separated Sample Baseline Note when no live attempts exist yet */}
      {showSampleBaseline && (
        <section className="rounded-xl border border-slate-200 bg-slate-50 p-5 space-y-2">
          <div className="text-xs font-semibold text-slate-700">
            Static Sample Roster Baseline (Reference Only — Not Live IndexedDB Data)
          </div>
          <div className="flex flex-wrap items-center gap-4 text-xs text-slate-600 tabular-nums">
            <span>Sample Lessons Completed: {student.lessonsCompleted}</span>
            <span>·</span>
            <span>Sample Avg Score: {student.averageScore}%</span>
            <span>·</span>
            <span>
              Sample Weak Topics:{' '}
              {student.weakTopics.length > 0 ? student.weakTopics.join(', ') : 'None'}
            </span>
          </div>
        </section>
      )}
    </div>
  );
};
