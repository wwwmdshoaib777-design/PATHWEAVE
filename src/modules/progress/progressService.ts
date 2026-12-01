import {
  ActivityRecord,
  Lesson,
  LessonProgressRecord,
  QuizAttemptRecord,
  StudentRosterRecord,
  SubjectId,
  TopicProgressRecord,
} from '../../types/domain';
import { getTopicDefinition, normalizeTopicKey } from '../adaptive/adaptiveQuestionBank';
import { createUniqueId, storageService } from '../storage/storageService';

export interface TopicWeakArea {
  topicName: string;
  occurrences: number;
  accuracyPercent: number | null;
  source: 'roster_sample' | 'quiz_attempts';
}

export interface SubjectProgressSummary {
  subjectId: SubjectId;
  totalLessons: number;
  completedLessons: number;
  inProgressLessons: number;
  completionPercent: number;
}

class ProgressService {
  async getStudentLessonProgress(studentId: string): Promise<LessonProgressRecord[]> {
    const adapter = await storageService.getAdapter();
    const all = await adapter.getAll<LessonProgressRecord>('progress');
    return all.filter((p) => p.studentId === studentId);
  }

  async getAllLessonProgress(): Promise<LessonProgressRecord[]> {
    const adapter = await storageService.getAdapter();
    return adapter.getAll<LessonProgressRecord>('progress');
  }

  async getTopicProgressForStudent(studentId: string): Promise<TopicProgressRecord[]> {
    const adapter = await storageService.getAdapter();
    const all = await adapter.getAll<TopicProgressRecord>('topicProgress');
    return all
      .filter((t) => t.studentId === studentId)
      .sort((a, b) => a.accuracyPercent - b.accuracyPercent);
  }

  async updateTopicProgressFromAttempt(
    attempt: QuizAttemptRecord
  ): Promise<TopicProgressRecord[]> {
    const adapter = await storageService.getAdapter();
    const grouped = new Map<
      string,
      { label: QuizAttemptRecord['topicResults'][number]['topicLabel']; total: number; correct: number }
    >();

    for (const item of attempt.topicResults) {
      const topicKey = normalizeTopicKey(item.topicKey);
      const def = getTopicDefinition(topicKey);
      const current = grouped.get(topicKey) ?? {
        label: def?.label ?? item.topicLabel,
        total: 0,
        correct: 0,
      };
      current.total += 1;
      if (item.correct) current.correct += 1;
      grouped.set(topicKey, current);
    }

    const updatedRecords: TopicProgressRecord[] = [];
    for (const [topicKey, delta] of grouped.entries()) {
      const id = `${attempt.studentId}::${topicKey}`;
      const existing = await adapter.get<TopicProgressRecord>('topicProgress', id);
      const questionsAnswered = (existing?.questionsAnswered ?? 0) + delta.total;
      const correctCount = (existing?.correctCount ?? 0) + delta.correct;
      const accuracyPercent =
        questionsAnswered > 0 ? Math.round((correctCount / questionsAnswered) * 100) : 0;

      const updated: TopicProgressRecord = {
        id,
        studentId: attempt.studentId,
        subjectId: attempt.subjectId,
        topicKey,
        topicLabel: delta.label,
        attemptsCount: (existing?.attemptsCount ?? 0) + 1,
        questionsAnswered,
        correctCount,
        accuracyPercent,
        lastPracticedAt: attempt.submittedAt,
      };

      await adapter.put('topicProgress', id, updated);
      updatedRecords.push(updated);
    }

    return updatedRecords;
  }

  async markLessonViewed(studentId: string, lessonId: string): Promise<LessonProgressRecord> {
    const adapter = await storageService.getAdapter();
    const key = `${studentId}::${lessonId}`;
    const existing = await adapter.get<LessonProgressRecord>('progress', key);

    if (existing && existing.status === 'completed') {
      const updated: LessonProgressRecord = {
        ...existing,
        lastViewedAt: new Date().toISOString(),
      };
      await adapter.put('progress', key, updated);
      return updated;
    }

    const record: LessonProgressRecord = {
      lessonId,
      studentId,
      status: 'in_progress',
      completionPercent: existing?.completionPercent ?? 45,
      lastViewedAt: new Date().toISOString(),
    };
    await adapter.put('progress', key, record);
    return record;
  }

  async markLessonCompleted(studentId: string, lessonId: string): Promise<LessonProgressRecord> {
    const adapter = await storageService.getAdapter();
    const key = `${studentId}::${lessonId}`;
    const now = new Date().toISOString();
    const record: LessonProgressRecord = {
      lessonId,
      studentId,
      status: 'completed',
      completionPercent: 100,
      lastViewedAt: now,
      completedAt: now,
    };
    await adapter.put('progress', key, record);
    return record;
  }

  computeSubjectSummaries(
    lessons: Lesson[],
    progressRecords: LessonProgressRecord[]
  ): SubjectProgressSummary[] {
    const subjects: SubjectId[] = ['math', 'science'];
    return subjects.map((subjectId) => {
      const subjectLessons = lessons.filter((l) => l.subjectId === subjectId);
      const completedLessons = subjectLessons.filter((l) =>
        progressRecords.some((p) => p.lessonId === l.id && p.status === 'completed')
      ).length;
      const inProgressLessons = subjectLessons.filter((l) =>
        progressRecords.some((p) => p.lessonId === l.id && p.status === 'in_progress')
      ).length;
      const completionPercent =
        subjectLessons.length > 0
          ? Math.round((completedLessons / subjectLessons.length) * 100)
          : 0;

      return {
        subjectId,
        totalLessons: subjectLessons.length,
        completedLessons,
        inProgressLessons,
        completionPercent,
      };
    });
  }

  /**
   * Computes weak topics strictly from live IndexedDB quizAttempts (no sample roster mixing)
   * and enforces the same minimum-question threshold (>= 2 questions) as the adaptive engine.
   */
  computeLiveTopicWeakAreas(attempts: QuizAttemptRecord[]): Array<{
    topicKey: string;
    topicName: string;
    questionsAttempted: number;
    correctCount: number;
    cumulativeAccuracyPercent: number;
    meetsMinThreshold: boolean;
    isWeak: boolean;
  }> {
    const topicMap = new Map<
      string,
      { topicName: string; total: number; correct: number }
    >();

    for (const attempt of attempts) {
      for (const item of attempt.topicResults) {
        const normalizedKey = normalizeTopicKey(item.topicKey);
        const def = getTopicDefinition(normalizedKey);
        const topicName = def?.label.en ?? item.topicLabel.en;
        const entry = topicMap.get(normalizedKey) ?? { topicName, total: 0, correct: 0 };
        entry.total += 1;
        if (item.correct) entry.correct += 1;
        topicMap.set(normalizedKey, entry);
      }
    }

    return Array.from(topicMap.entries())
      .map(([topicKey, stats]) => {
        const cumulativeAccuracyPercent =
          stats.total > 0 ? Math.round((stats.correct / stats.total) * 100) : 0;
        const meetsMinThreshold = stats.total >= 2;
        return {
          topicKey,
          topicName: stats.topicName,
          questionsAttempted: stats.total,
          correctCount: stats.correct,
          cumulativeAccuracyPercent,
          meetsMinThreshold,
          isWeak: meetsMinThreshold && cumulativeAccuracyPercent < 50,
        };
      })
      .sort((a, b) => {
        if (a.meetsMinThreshold !== b.meetsMinThreshold) {
          return a.meetsMinThreshold ? -1 : 1;
        }
        return a.cumulativeAccuracyPercent - b.cumulativeAccuracyPercent;
      });
  }

  /**
   * Static sample classroom roster baseline only (never mixed with live IndexedDB attempts).
   */
  computeSampleRosterWeakAreas(students: StudentRosterRecord[]): Array<{
    topicName: string;
    occurrences: number;
  }> {
    const counts = new Map<string, number>();
    for (const student of students) {
      if (student.origin !== 'sample') continue;
      for (const topic of student.weakTopics) {
        const normalizedName = topic === 'Area & Perimeter' ? 'Geometry' : topic;
        counts.set(normalizedName, (counts.get(normalizedName) ?? 0) + 1);
      }
    }
    return Array.from(counts.entries())
      .map(([topicName, occurrences]) => ({ topicName, occurrences }))
      .sort((a, b) => b.occurrences - a.occurrences);
  }

  computeTopicWeakAreas(
    students: StudentRosterRecord[],
    attempts: QuizAttemptRecord[]
  ): TopicWeakArea[] {
    const topicMap = new Map<
      string,
      { rosterCount: number; quizTotal: number; quizCorrect: number }
    >();

    for (const student of students) {
      for (const topic of student.weakTopics) {
        const normalizedName = topic === 'Area & Perimeter' ? 'Geometry' : topic;
        const entry = topicMap.get(normalizedName) ?? { rosterCount: 0, quizTotal: 0, quizCorrect: 0 };
        entry.rosterCount += 1;
        topicMap.set(normalizedName, entry);
      }
    }

    for (const attempt of attempts) {
      for (const item of attempt.topicResults) {
        const normalizedKey = normalizeTopicKey(item.topicKey);
        const def = getTopicDefinition(normalizedKey);
        const label = def?.label.en ?? item.topicLabel.en;
        const entry = topicMap.get(label) ?? { rosterCount: 0, quizTotal: 0, quizCorrect: 0 };
        entry.quizTotal += 1;
        if (item.correct) entry.quizCorrect += 1;
        topicMap.set(label, entry);
      }
    }

    const result: TopicWeakArea[] = [];
    for (const [topicName, stats] of topicMap.entries()) {
      const accuracyPercent =
        stats.quizTotal > 0 ? Math.round((stats.quizCorrect / stats.quizTotal) * 100) : null;
      result.push({
        topicName,
        occurrences: stats.rosterCount,
        accuracyPercent,
        source: stats.quizTotal > 0 ? 'quiz_attempts' : 'roster_sample',
      });
    }

    return result.sort((a, b) => {
      if (a.accuracyPercent !== null && b.accuracyPercent !== null) {
        return a.accuracyPercent - b.accuracyPercent;
      }
      return b.occurrences - a.occurrences;
    });
  }

  async logActivity(record: Omit<ActivityRecord, 'id' | 'timestamp'>): Promise<ActivityRecord> {
    const adapter = await storageService.getAdapter();
    const item: ActivityRecord = {
      ...record,
      id: createUniqueId('act'),
      timestamp: new Date().toISOString(),
    };
    await adapter.put('activity', item.id, item);
    return item;
  }

  async getRecentActivity(): Promise<ActivityRecord[]> {
    const adapter = await storageService.getAdapter();
    const all = await adapter.getAll<ActivityRecord>('activity');
    return all
      .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
      .slice(0, 20);
  }
}

export const progressService = new ProgressService();
