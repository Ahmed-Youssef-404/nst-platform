// src/lib/data/get-session-detail.ts
// Fetches a single Session with all of its Tasks and Hints, for the
// Instructor session-detail page. Also verifies the requesting Instructor
// is actually assigned to the Group that owns this Session's Level -
// returns null if not found or not authorized, so the page can 404/redirect
// rather than leak another Instructor's content.

import { PrismaClient } from "@/generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { isTaskActivityUnreviewed } from "@/lib/submissions/task-activity";
import { computeTaskFirstSolverSuggestions } from "@/lib/submissions/first-solver";
import { computeSessionStatus, type SessionStatus } from "./get-my-groups";
import type {
    TaskTypeCode,
    SubmissionModeCode,
    SessionFeedbackDetail,
    SessionFeedbackStats,
    FirstSolverSuggestion,
} from "@/types/types";
import type { StudentAvatarConfig } from "@/types/avatar";
import {
    getHintUnlockLookup,
    buildTaskHintUsage,
    type TaskHintUsage,
} from "./get-hint-usage";

const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter });

// One row per Student in the Group, for attendance/engagement tracking on
// this Session. `attendanceStatus` is null until the Instructor records it
// (no default - we don't want to silently assume PRESENT or ABSENT).
// `engagementGiven` is one-way: true once recorded, and recordSessionEngagement
// throws if called again for the same (student, session) - there is no UI
// path to un-give it, matching the backend.
export interface SessionDetailRosterEntry {
    studentId: string;
    studentName: string;
    attendanceStatus: "PRESENT" | "ABSENT" | null;
    engagementGiven: boolean;
    // Number of DISTINCT tasks in this Session with unreviewed student
    // activity for this student.
    newActivityCount: number;
    avatarConfig?: StudentAvatarConfig | null;
}

export interface SessionDetailHint {
    id: string;
    order: number;
    content: string;
    cost: number;
}

// One row per Student in the Group, for a single INTERNAL Task.
// `submission` is null when the Student hasn't submitted anything yet -
// the Instructor still needs to see the Student's name in that case, to
// know who's late.
export interface SessionDetailSubmission {
    studentId: string;
    studentName: string;
    avatarConfig?: StudentAvatarConfig | null;
    // Hints this student unlocked for THIS task (from existing HintUnlock
    // records). Present even when the student has no submission.
    hintUsage: TaskHintUsage;
    submission: {
        id: string;
        mode: SubmissionModeCode;
        fileUrl: string | null;
        externalLink: string | null;
        textContent: string | null;
        submittedAt: Date;
        lastSavedAt: Date | null;
        isLocked: boolean;
        isGraded: boolean;
        understandingScore: number | null;
        approachScore: number | null;
        correctnessScore: number | null;
        implementationScore: number | null;
        instructorComment: string | null;
        // Student-activity tracking (shared across the Group's instructors).
        // `activityVersion` is the version this payload shows; the review
        // action acknowledges exactly that version.
        activityVersion: number;
        hasNewActivity: boolean;
        taskGrade: {
            id: string;
            totalPoints: number | null;
            markedInvalid: boolean;
            fieldScores: {
                rubricFieldId: string;
                awardedPoints: number;
            }[];
        } | null;
    } | null;
}

export interface SessionDetailRubricField {
    id: string;
    fieldName: string;
    maxPoints: number;
    order: number;
}

export interface SessionDetailTask {
    id: string;
    title: string;
    description: string;
    type: TaskTypeCode;
    deadline: Date;
    isBonus: boolean;
    allowedSubmissionMode: SubmissionModeCode | null;
    hints: SessionDetailHint[];
    rubricFields: SessionDetailRubricField[];
    // First Solver ranking & suggestion (INTERNAL tasks only, null for EXTERNAL).
    firstSolver: FirstSolverSuggestion | null;
    // Only populated for INTERNAL tasks - EXTERNAL tasks have no submissions.
    submissions: SessionDetailSubmission[];
}

export interface SessionDetail {
    id: string;
    levelId: string;
    groupId: string;
    groupName: string;
    levelName: string;
    title: string;
    startTime: Date;
    durationMinutes: number;
    recordingLink: string | null;
    status: SessionStatus;
    tasks: SessionDetailTask[];
    // Attendance/engagement roster - only meaningful once status is
    // "completed" (see comment in session-detail-view.tsx for why).
    roster: SessionDetailRosterEntry[];
    feedbacks: SessionFeedbackDetail[];
    feedbackStats: SessionFeedbackStats;
}

// Minimal shape needed to decide whether a Submission has unreviewed
// student activity. A Submission counts as handled once it's graded.
interface ActivitySource {
    activityVersion: number;
    gradedAt: Date | null;
    activityReview: { reviewedVersion: number } | null;
    taskGrade: { finalizedAt: Date | null } | null;
}

function submissionHasNewActivity(submission: ActivitySource): boolean {
    return isTaskActivityUnreviewed({
        activityVersion: submission.activityVersion,
        reviewedVersion: submission.activityReview?.reviewedVersion,
        isGraded:
            Boolean(submission.gradedAt) ||
            submission.taskGrade?.finalizedAt != null,
    });
}

export async function getSessionDetail(
    sessionId: string,
    instructorId: string
): Promise<SessionDetail | null> {
    const session = await prisma.session.findUnique({
        where: { id: sessionId },
        include: {
            level: { include: { group: true } },
            tasks: {
                include: {
                    hints: { orderBy: { order: "asc" } },
                    rubricFields: { orderBy: { order: "asc" } },
                    submissions: {
                        include: {
                            taskGrade: {
                                include: {
                                    fieldScores: {
                                        select: {
                                            rubricFieldId: true,
                                            awardedPoints: true,
                                        },
                                    },
                                },
                            },
                            activityReview: {
                                select: { reviewedVersion: true },
                            },
                        },
                    },
                },
            },
        },
    });

    if (!session) return null;

    const assignment = await prisma.instructorGroup.findUnique({
        where: {
            instructorId_groupId: {
                instructorId,
                groupId: session.level.groupId,
            },
        },
    });

    if (!assignment) return null;

    // Every Student in the Group, needed so the grading UI can show who
    // hasn't submitted yet - not just who has. Fetched once and reused
    // across every INTERNAL task in this Session.
    const groupStudents = await prisma.student.findMany({
        where: { groupId: session.level.groupId },
        select: { id: true, name: true, avatarConfig: true },
        orderBy: { name: "asc" },
    });

    // Hint unlocks for every roster student on every hint of this Session's
    // INTERNAL tasks - a single query, grouped in memory per student/task.
    const hintLookup = await getHintUnlockLookup(
        groupStudents.map((s) => s.id),
        session.tasks
            .filter((t) => t.type === "INTERNAL")
            .flatMap((t) => t.hints.map((h) => h.id))
    );

    // Existing Attendance rows for this Session (one per student max,
    // enforced by the unique constraint), SESSION_ENGAGEMENT
    // transactions already recorded for it, all SessionFeedback rows,
    // and unified First Solver suggestions for INTERNAL tasks.
    const [attendanceRows, engagementTransactions, feedbackRows, firstSolverSuggestions] = await Promise.all([
        prisma.attendance.findMany({
            where: { sessionId },
            select: { studentId: true, status: true },
        }),
        prisma.sTTransaction.findMany({
            where: { reason: "SESSION_ENGAGEMENT", relatedEntityId: sessionId },
            select: { studentId: true },
        }),
        prisma.sessionFeedback.findMany({
            where: { sessionId },
            include: {
                student: { select: { id: true, name: true, email: true, avatarConfig: true } },
            },
            orderBy: { createdAt: "desc" },
        }),
        computeTaskFirstSolverSuggestions(prisma, {
            track: "INTERMEDIATE",
            groupId: session.level.groupId,
            tasks: session.tasks.map((t) => ({
                id: t.id,
                title: t.title,
                type: t.type,
                closesAt: t.deadline,
                firstSolverClosed: t.firstSolverClosed,
            })),
        }),
    ]);
    const firstSolverByTaskId = new Map(
        firstSolverSuggestions.map((s) => [s.taskId, s])
    );
    const attendanceByStudent = new Map(
        attendanceRows.map((a) => [a.studentId, a.status])
    );
    const engagedStudentIds = new Set(
        engagementTransactions.map((t) => t.studentId)
    );

    // Per student: number of DISTINCT tasks in this Session with unreviewed
    // activity (one Submission per (student, task), so counting rows is
    // counting tasks).
    const newActivityByStudent = new Map<string, number>();
    for (const task of session.tasks) {
        if (task.type !== "INTERNAL") continue;
        for (const submission of task.submissions) {
            if (!submissionHasNewActivity(submission)) continue;
            newActivityByStudent.set(
                submission.studentId,
                (newActivityByStudent.get(submission.studentId) ?? 0) + 1
            );
        }
    }

    const totalFeedbacks = feedbackRows.length;
    const totalEligibleStudents = groupStudents.length;
    const ratingSum = feedbackRows.reduce((acc, f) => acc + f.rating, 0);
    const averageRating =
        totalFeedbacks > 0 ? Math.round((ratingSum / totalFeedbacks) * 10) / 10 : null;

    const ratingDistribution: Record<number, number> = {};
    for (let r = 1; r <= 10; r++) {
        ratingDistribution[r] = 0;
    }
    for (const f of feedbackRows) {
        ratingDistribution[f.rating] = (ratingDistribution[f.rating] || 0) + 1;
    }

    return {
        id: session.id,
        levelId: session.levelId,
        groupId: session.level.groupId,
        groupName: session.level.group.name,
        levelName: session.level.name,
        title: session.title,
        startTime: session.startTime,
        durationMinutes: session.durationMinutes,
        recordingLink: session.recordingLink,
        status: computeSessionStatus(session.startTime, session.durationMinutes),
        roster: groupStudents.map((student) => ({
            studentId: student.id,
            studentName: student.name,
            attendanceStatus: attendanceByStudent.get(student.id) ?? null,
            engagementGiven: engagedStudentIds.has(student.id),
            newActivityCount: newActivityByStudent.get(student.id) ?? 0,
            avatarConfig: (student.avatarConfig as unknown as StudentAvatarConfig) ?? null,
        })),
        feedbacks: feedbackRows.map((f) => ({
            id: f.id,
            studentId: f.studentId,
            studentName: f.student.name,
            studentEmail: f.student.email,
            rating: f.rating,
            comment: f.comment,
            createdAt: f.createdAt,
            avatarConfig: (f.student.avatarConfig as unknown as StudentAvatarConfig) ?? null,
        })),
        feedbackStats: {
            totalFeedbacks,
            totalEligibleStudents,
            averageRating,
            ratingDistribution,
        },
        tasks: session.tasks.map((task) => ({
            id: task.id,
            title: task.title,
            description: task.description,
            type: task.type as TaskTypeCode,
            deadline: task.deadline,
            isBonus: task.isBonus,
            allowedSubmissionMode: task.allowedSubmissionMode as SubmissionModeCode | null,
            hints: task.hints.map((hint) => ({
                id: hint.id,
                order: hint.order,
                content: hint.content,
                cost: hint.cost,
            })),
            rubricFields: task.rubricFields.map((rf) => ({
                id: rf.id,
                fieldName: rf.fieldName,
                maxPoints: rf.maxPoints,
                order: rf.order,
            })),
            firstSolver:
                task.type === "INTERNAL"
                    ? (firstSolverByTaskId.get(task.id) ?? null)
                    : null,
            submissions:
                task.type === "INTERNAL"
                    ? groupStudents.map((student) => {
                        const submission = task.submissions.find(
                            (s) => s.studentId === student.id
                        );
                        return {
                            studentId: student.id,
                            studentName: student.name,
                            avatarConfig: (student.avatarConfig as unknown as StudentAvatarConfig) ?? null,
                            hintUsage: buildTaskHintUsage(
                                task.hints,
                                student.id,
                                hintLookup
                            ),
                            submission: submission
                                ? {
                                    id: submission.id,
                                    mode: submission.mode as SubmissionModeCode,
                                    fileUrl: submission.fileUrl,
                                    externalLink: submission.externalLink,
                                    textContent: submission.textContent,
                                    submittedAt: submission.submittedAt,
                                    lastSavedAt: submission.lastSavedAt,
                                    isLocked: submission.isLocked,
                                    isGraded: !!submission.gradedAt,
                                    understandingScore: submission.understandingScore,
                                    approachScore: submission.approachScore,
                                    correctnessScore: submission.correctnessScore,
                                    implementationScore: submission.implementationScore,
                                    instructorComment: submission.instructorComment,
                                    activityVersion: submission.activityVersion,
                                    hasNewActivity: submissionHasNewActivity(submission),
                                    taskGrade: submission.taskGrade
                                        ? {
                                            id: submission.taskGrade.id,
                                            totalPoints: submission.taskGrade.totalPoints,
                                            markedInvalid: submission.taskGrade.markedInvalid,
                                            fieldScores: submission.taskGrade.fieldScores,
                                        }
                                        : null,
                                }
                                : null,
                        };
                    })
                    : [],
        })),
    };
}