import { logger } from '@hughescr/logger';
import type { PendingQuestion, QuestionAnswer, QuestionOutcome, QuestionResult } from './types';
import type { ChannelId } from '@/agent/types';

interface StoredQuestion {
    question: PendingQuestion
    timer:    NodeJS.Timeout
    resolve:  (result: QuestionResult) => void
}

export class QuestionRegistry {
    // Key by channel:thread for fast lookup
    private readonly questionsByLocation = new Map<string, StoredQuestion>();
    // Key by questionId for resolution
    private readonly questionsById = new Map<string, StoredQuestion>();

    /**
     * Register a question and return a promise that resolves when answered or times out.
     */
    register(question: Omit<PendingQuestion, 'state'>): Promise<QuestionResult> {
        const locationKey = this.makeLocationKey(question.channelId, question.threadId);

        // Cancel any existing question for this location
        const existing = this.questionsByLocation.get(locationKey);
        if(existing) {
            logger.warn({
                oldQuestionId: existing.question.questionId,
                newQuestionId: question.questionId,
                channelId:     question.channelId,
                msg:           'Replacing existing pending question',
            });

            this.endQuestion(existing, { state: 'cancelled', reason: 'replaced' });
        }

        return new Promise<QuestionResult>((resolve) => {
            const stored: StoredQuestion = {
                question: { ...question, state: 'waiting' },
                timer:    setTimeout(() => this.endQuestion(stored, { state: 'timed_out' }), question.expiresAt - question.createdAt),
                resolve
            };

            this.questionsById.set(question.questionId, stored);
            this.questionsByLocation.set(locationKey, stored);

            logger.debug({
                questionId: question.questionId,
                channelId:  question.channelId,
                threadId:   question.threadId,
                expiresIn:  question.expiresAt - question.createdAt,
                msg:        'Question registered',
            });
        });
    }

    /**
     * Check if a message might be an answer to a pending question.
     * Returns the pending question if found, null otherwise.
     */

    findPendingQuestion(channelId: ChannelId, threadId?: string): PendingQuestion | null {
        const locationKey = this.makeLocationKey(channelId, threadId);
        const stored = this.questionsByLocation.get(locationKey);

        if(!stored) {
            return null;
        }

        const now = Date.now();
        if(stored.question.state !== 'waiting' || stored.question.expiresAt < now) {
            return null;
        }

        return stored.question;
    }

    /**
     * Get a question by its ID.
     * Returns the question if found, null otherwise.
     */

    getQuestion(questionId: string): PendingQuestion | null {
        const stored = this.questionsById.get(questionId);
        return stored ? stored.question : null;
    }

    /**
     * Resolve a question with an answer.
     */
    resolveWithAnswer(questionId: string, answer: QuestionAnswer): void {
        const stored = this.questionsById.get(questionId);
        if(stored) {
            this.endQuestion(stored, { state: 'answered', answer });
        }
    }

    /**
     * Cancel a question (e.g., due to interruption).
     */
    cancel(questionId: string): void {
        const stored = this.questionsById.get(questionId);
        if(stored) {
            this.endQuestion(stored, { state: 'cancelled', reason: 'interrupted' });
        }
    }

    /**
     * Stop the registry and clean up all timers.
     */
    stop(): void {
        for(const stored of this.questionsByLocation.values()) {
            this.endQuestion(stored, { state: 'cancelled', reason: 'shutdown' });
        }
    }

    private makeLocationKey(channelId: ChannelId, threadId?: string): string {
        return `${channelId}:${threadId ?? 'main'}`;
    }

    /**
     * The only way a question ends. It leaves both maps and its timer stops, so nothing can end it
     * again. The state is set for callers that still hold the question.
     */
    private endQuestion({ question, timer, resolve }: StoredQuestion, outcome: QuestionOutcome): void {
        const { questionId, channelId, threadId } = question;
        question.state = outcome.state;
        clearTimeout(timer);
        // A later question that reused the id keeps its entry.
        if(this.questionsById.get(questionId)?.question === question) {
            this.questionsById.delete(questionId);
        }
        this.questionsByLocation.delete(this.makeLocationKey(channelId, threadId));
        resolve({ questionId, channelId, threadId, ...outcome });
    }
}
