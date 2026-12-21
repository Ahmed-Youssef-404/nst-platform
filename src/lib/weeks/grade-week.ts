// src/lib/weeks/grade-week.ts
//
// BEGINNER track: Instructor-side grading for a Week's Tasks. Mirrors
// INTERMEDIATE's gradeSubmission (instructor-events.ts) conceptually, but
// uses the free-form TaskGrade/TaskGradeField draft/finalize model instead
// of gradeSubmission's fixed 4-column + immediate-ST approach.
//
// Three operations, meant to be used in this order by the grading UI:
//   1. saveDraftGrade   - award/edit rubric points (or mark invalid) for
//                         ONE submission. Pure draft, zero ST effect,
//                         freely re-editable, no timing rules.
//   2. suggestFirstSolvers - read-only. For every Task in a Week, finds
//                         the earliest manual-lock submitter. Never
//                         writes anything or applies any reward itself -
//                         the Instructor reviews this list and explicitly
//                         confirms via finalizeWeekGrading's
//                         firstSolverTaskIds.
//   3. finalizeWeekGrading - the atomic finish. For one student+Week:
//         - reads every Task in the Week and that student's TaskGrade
//           drafts (if any) + Submission status
//         - computes the score for each Task per the agreed formula
//         - sets finalizedAt + totalPoints on every TaskGrade in the batch
//         - creates every resulting STTransaction (one per component,
//           distinct `reason` each), applying the late-resource halving
//           to the summed positive components only
//       ALL of this happens in one Prisma transaction: either the whole
//       student+Week grading batch commits, or none of it does.
//
// Formula (identical for BEGINNER and INTERMEDIATE, BEGINNER-only here):
//   rubric total (sum of awarded TaskGradeField points, max 15)
//   + 5 if Task.isBonus
//   + 5 if this student is the confirmed first solver for the Task
//   + 10 once per Week if every Task in the Week has a submission
//   - 10 if a Task has no submission at all, OR the Instructor marked the
//     student's solution invalid/unsubmitted (no rubric points either way)
// The late-resource halving applies to the SUM of positive components
// (rubric+bonus+first-solver+finish-all) for the whole batch; the -10
// penalty per Task is never halved.

import { PrismaClient } from "@/generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { applySTChange } from "@/lib/st-economy/create-transaction";
import type {
    SaveDraftGradeInput,
    DraftGradeResult,
    FirstSolverSuggestionInput,
    FirstSolverSuggestion,
    FinalizeWeekGradingInput,
    FinalizeWeekGradingResult,
} from "@/types/types";
import {
    hasValidTaskSubmissionContent,
    isRewardHalvedForResource,
} from "@/lib/weeks/resource-eligibility";
import {
    computeTaskFirstSolverSuggestions,
    getFirstSolverIdempotencyKey,
    getTaskFirstSolverContext,
    lockRowsForUpdate,
} from "@/lib/submissions/first-solver";

const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });
const defaultPrisma = new PrismaClient({ adapter });

const FINISH_ALL_BONUS = 10;
const BONUS_TASK_POINTS = 5;
const FIRST_SOLVER_POINTS = 5;
const NOT_SUBMITTED_PENALTY = 10;

async function assertInstructorAssignedToGroup(
    db: Pick<PrismaClient, "instructorGroup">,
    instructorId: string,
    groupId: string
): Promise<void> {
    const assignment = await db.instructorGroup.findUnique({
        where: {
            instructorId_groupId: { instructorId, groupId },
        },
    });

    if (!assignment) {
        throw new Error("You are not assigned to this Group.");
    }
}

// Resolves a SaveDraftGradeInput to a concrete submissionId, creating the
// synthetic EXTERNAL-task Submission row on first use if the caller
// identified the target via (studentId, taskId) instead of an existing
// submissionId. Also loads exactly what saveDraftGrade needs from the
// resolved Submission's Task (groupId for auth, rubric fields for
// validation) plus its current TaskGrade (to block edits after finalize).
async function resolveSubmissionForGrading(
    db: PrismaClient,
    input: SaveDraftGradeInput
): Promise<{
    submissionId: string;
    taskId: string;
    studentId: string;
    task: {
        weekId: string | null;
        week: { groupId: string } | null;
        rubricFields: { id: string; maxPoints: number }[];
    };
    taskGrade: { finalizedAt: Date | null } | null;
}> {
    if ("submissionId" in input) {
        const submission = await db.submission.findUnique({
            where: { id: input.submissionId },
            include: {
                task: {
                    select: {
                        weekId: true,
                        week: { select: { groupId: true } },
                        rubricFields: { select: { id: true, maxPoints: true } },
                    },
                },
                taskGrade: { select: { finalizedAt: true } },
            },
        });

        if (!submission || !submission.task.weekId || !submission.task.week) {
            throw new Error(
                "Submission not found or does not belong to a BEGINNER Task."
            );
        }

        return {
            submissionId: submission.id,
            taskId: submission.taskId,
            studentId: submission.studentId,
            task: submission.task,
            taskGrade: submission.taskGrade,
        };
    }

    // (studentId, taskId) path - EXTERNAL Task, no on-platform Submission
    // exists yet. Verify the Task really is EXTERNAL (INTERNAL Tasks must
    // go through the submissionId path - they have a real Submission the
    // student created) and synthesize one, reusing it on repeat calls via
    // the (studentId, taskId) unique constraint.
    const task = await db.task.findUnique({
        where: { id: input.taskId },
        select: {
            type: true,
            weekId: true,
            week: { select: { groupId: true } },
            rubricFields: { select: { id: true, maxPoints: true } },
        },
    });

    if (!task || !task.weekId || !task.week) {
        throw new Error("Task not found or does not belong to a BEGINNER Week.");
    }

    if (task.type !== "EXTERNAL") {
        throw new Error(
            "This Task is INTERNAL and already has a Submission - pass submissionId instead of studentId/taskId."
        );
    }

    const submission = await db.submission.upsert({
        where: {
            studentId_taskId: { studentId: input.studentId, taskId: input.taskId },
        },
        create: {
            studentId: input.studentId,
            taskId: input.taskId,
            mode: "EXTERNAL",
            status: "SUBMITTED",
        },
        update: {},
        include: { taskGrade: { select: { finalizedAt: true } } },
    });

    return {
        submissionId: submission.id,
        taskId: input.taskId,
        studentId: input.studentId,
        task: { weekId: task.weekId, week: task.week, rubricFields: task.rubricFields },
        taskGrade: submission.taskGrade,
    };
}

// ------------------------------------------------------------------
// 1. saveDraftGrade
// ------------------------------------------------------------------
export async function saveDraftGrade(
    input: SaveDraftGradeInput,
    options?: {
        prisma?: PrismaClient;
    }
): Promise<DraftGradeResult> {
    const prisma = options?.prisma ?? defaultPrisma;
    const resolved = await resolveSubmissionForGrading(prisma, input);
    const { submissionId, task, taskGrade } = resolved;

    await assertInstructorAssignedToGroup(prisma, input.gradedBy, task.week!.groupId);

    if (taskGrade?.finalizedAt) {
        throw new Error(
            "This student's Week has already been finalized. Grading can no longer be changed here - use a manual correction instead."
        );
    }

    if (!input.markedInvalid) {
        const fieldsById = new Map(
            task.rubricFields.map((f) => [f.id, f.maxPoints])
        );

        for (const score of input.fieldScores) {
            const maxPoints = fieldsById.get(score.rubricFieldId);
            if (maxPoints === undefined) {
                throw new Error(
                    `Rubric field ${score.rubricFieldId} does not belong to this Task.`
                );
            }
            if (
                !Number.isInteger(score.awardedPoints) ||
                score.awardedPoints < 0 ||
                score.awardedPoints > maxPoints
            ) {
                throw new Error(
                    `Awarded points for rubric field ${score.rubricFieldId} must be a whole number between 0 and ${maxPoints}.`
                );
            }
        }

        const providedIds = new Set(
            input.fieldScores.map((s) => s.rubricFieldId)
        );
        for (const field of task.rubricFields) {
            if (!providedIds.has(field.id)) {
                throw new Error(
                    `Missing a score for rubric field ${field.id}. All rubric fields must be scored (0 is allowed).`
                );
            }
        }
    }

    const taskGradeRow = await prisma.$transaction(async (tx) => {
        // Consistent lock order (Task first, then Student) so draft grading and
        // invalidation cannot race with finalizeWeekGrading or confirmTaskFirstSolver.
        await lockRowsForUpdate(tx, "tasks", [resolved.taskId]);
        await lockRowsForUpdate(tx, "students", [resolved.studentId]);

        const txSubmission = await tx.submission.findUnique({
            where: { id: submissionId },
            select: {
                taskGrade: { select: { finalizedAt: true } },
            },
        });

        if (txSubmission?.taskGrade?.finalizedAt) {
            throw new Error(
                "This student's Week has already been finalized. Grading can no longer be changed here - use a manual correction instead."
            );
        }

        const grade = await tx.taskGrade.upsert({
            where: { submissionId },
            create: {
                submissionId,
                gradedBy: input.gradedBy,
                markedInvalid: input.markedInvalid,
            },
            update: {
                gradedBy: input.gradedBy,
                markedInvalid: input.markedInvalid,
            },
        });

        await tx.taskGradeField.deleteMany({
            where: { taskGradeId: grade.id },
        });

        if (!input.markedInvalid && input.fieldScores.length > 0) {
            await tx.taskGradeField.createMany({
                data: input.fieldScores.map((score) => ({
                    taskGradeId: grade.id,
                    rubricFieldId: score.rubricFieldId,
                    awardedPoints: score.awardedPoints,
                })),
            });
        }

        if (input.instructorComment !== undefined) {
            await tx.submission.update({
                where: { id: submissionId },
                data: {
                    instructorComment: input.instructorComment ? input.instructorComment.trim() : null,
                },
            });
        }

        return grade;
    });

    return {
        id: taskGradeRow.id,
        submissionId,
        gradedBy: input.gradedBy,
        finalizedAt: null,
        fieldScores: input.markedInvalid ? [] : input.fieldScores,
        markedInvalid: input.markedInvalid,
        instructorComment: input.instructorComment ? input.instructorComment.trim() : null,
    };
}

// ------------------------------------------------------------------
// 2. suggestFirstSolvers - read-only, never applies anything
// ------------------------------------------------------------------
export async function suggestFirstSolvers(
    input: FirstSolverSuggestionInput,
    options?: {
        prisma?: PrismaClient;
        now?: () => Date;
    }
): Promise<FirstSolverSuggestion[]> {
    const prisma = options?.prisma ?? defaultPrisma;
    const now = options?.now ? options.now() : new Date();

    const week = await prisma.week.findUniqueOrThrow({
        where: { id: input.weekId },
        select: {
            groupId: true,
            endDate: true,
            tasks: {
                where: { type: "INTERNAL" },
                select: { id: true, title: true, type: true, firstSolverClosed: true },
                orderBy: { createdAt: "asc" },
            },
        },
    });

    return computeTaskFirstSolverSuggestions(prisma, {
        track: "BEGINNER",
        groupId: week.groupId,
        tasks: week.tasks.map((t) => ({
            id: t.id,
            title: t.title,
            type: t.type,
            closesAt: week.endDate,
            firstSolverClosed: t.firstSolverClosed,
        })),
        now,
    });
}

// ------------------------------------------------------------------
// 3. finalizeWeekGrading - the atomic finish for one student+Week
// ------------------------------------------------------------------
export async function finalizeWeekGrading(
    input: FinalizeWeekGradingInput,
    options?: {
        prisma?: PrismaClient;
        now?: () => Date;
    }
): Promise<FinalizeWeekGradingResult> {
    const prisma = options?.prisma ?? defaultPrisma;
    const getNow = options?.now ?? (() => new Date());

    const week = await prisma.week.findUnique({
        where: { id: input.weekId },
        select: {
            id: true,
            groupId: true,
            endDate: true,
            tasks: {
                select: {
                    id: true,
                    title: true,
                    isBonus: true,
                    type: true,
                    allowedSubmissionMode: true,
                },
            },
        },
    });

    if (!week) {
        throw new Error("Week not found.");
    }

    await assertInstructorAssignedToGroup(prisma, input.gradedBy, week.groupId);

    const taskIds = week.tasks.map((t) => t.id);
    const taskMap = new Map(week.tasks.map((t) => [t.id, t]));
    const firstSolverSet = new Set(input.firstSolverTaskIds);
    const distinctFirstSolverTaskIds = Array.from(firstSolverSet);

    for (const fsTaskId of distinctFirstSolverTaskIds) {
        const fsTask = taskMap.get(fsTaskId);
        if (!fsTask) {
            throw new Error("First Solver task does not belong to this Week.");
        }
        if (fsTask.type !== "INTERNAL") {
            throw new Error("EXTERNAL tasks cannot receive First Solver bonus.");
        }
    }

    // ONE outer transaction: lock Week's Tasks first (sorted by id), then Student,
    // re-read Week/Submission/TaskGrade/STTransaction state inside tx, validate First Solver
    // eligibility strictly inside tx, write TaskGrades, and write STTransactions atomically.
    return prisma.$transaction(async (tx) => {
        await lockRowsForUpdate(tx, "tasks", taskIds);
        await lockRowsForUpdate(tx, "students", [input.studentId]);

        const txWeek = await tx.week.findUnique({
            where: { id: input.weekId },
            select: {
                id: true,
                groupId: true,
                endDate: true,
                tasks: {
                    select: {
                        id: true,
                        title: true,
                        isBonus: true,
                        type: true,
                        allowedSubmissionMode: true,
                        firstSolverClosed: true,
                    },
                },
            },
        });

        if (!txWeek) {
            throw new Error("Week not found.");
        }

        const txTaskIds = txWeek.tasks.map((t) => t.id);
        const txTaskMap = new Map(txWeek.tasks.map((t) => [t.id, t]));

        for (const fsTaskId of distinctFirstSolverTaskIds) {
            const fsTask = txTaskMap.get(fsTaskId);
            if (!fsTask) {
                throw new Error("First Solver task does not belong to this Week.");
            }
            if (fsTask.type !== "INTERNAL") {
                throw new Error("EXTERNAL tasks cannot receive First Solver bonus.");
            }
        }

        const now = getNow();

        if (
            distinctFirstSolverTaskIds.length > 0 &&
            now.getTime() < txWeek.endDate.getTime()
        ) {
            throw new Error(
                "First Solver cannot be confirmed before the Week deadline passes."
            );
        }

        const resource = await tx.weekResourceSubmission.findUnique({
            where: {
                studentId_weekId: { studentId: input.studentId, weekId: txWeek.id },
            },
            select: {
                type: true,
                fileUrl: true,
                driveUrl: true,
                status: true,
                lockedAt: true,
            },
        });

        // Any status other than ACCEPTED (PENDING, REJECTED, or no valid resource at
        // all) triggers the halving - only an explicit ACCEPTED verdict on a valid
        // resource (FILE or DRIVE_LINK) avoids it.
        const wasHalvedDueToLateResource = isRewardHalvedForResource(resource);

        const submissions = await tx.submission.findMany({
            where: { studentId: input.studentId, taskId: { in: txTaskIds } },
            select: {
                id: true,
                taskId: true,
                mode: true,
                fileUrl: true,
                externalLink: true,
                textContent: true,
                lastSavedAt: true,
                taskGrade: {
                    select: {
                        finalizedAt: true,
                        markedInvalid: true,
                        fieldScores: { select: { awardedPoints: true } },
                    },
                },
            },
        });

        const submissionByTask = new Map(submissions.map((s) => [s.taskId, s]));

        // Guard inside the transaction after acquiring the student lock so
        // concurrent finalize requests can never double-award ST.
        const existingGradingTx = await tx.sTTransaction.findFirst({
            where: {
                studentId: input.studentId,
                weekId: txWeek.id,
                reason: {
                    in: [
                        "RUBRIC_GRADING",
                        "BONUS_TASK_SOLVED",
                        "FIRST_SOLVER",
                        "FINISH_ALL_TASKS",
                        "TASK_NOT_SUBMITTED",
                    ],
                },
            },
            select: { id: true },
        });

        if (
            submissions.some((s) => s.taskGrade?.finalizedAt != null) ||
            existingGradingTx !== null
        ) {
            throw new Error(
                "This student's Week grading has already been finalized."
            );
        }

        // Validate every confirmed First Solver task strictly inside the tx.
        for (const fsTaskId of distinctFirstSolverTaskIds) {
            const fsTask = txTaskMap.get(fsTaskId)!;
            const fsSub = submissionByTask.get(fsTaskId);
            const fsMarkedInvalid = fsSub?.taskGrade?.markedInvalid ?? false;

            if (
                !fsSub ||
                fsMarkedInvalid ||
                !fsSub.lastSavedAt ||
                fsSub.lastSavedAt.getTime() >= txWeek.endDate.getTime() ||
                !hasValidTaskSubmissionContent(fsSub)
            ) {
                throw new Error(
                    `Submission for "${fsTask.title}" is not eligible for the First Solver bonus.`
                );
            }

            const existingAward = await tx.sTTransaction.findFirst({
                where: {
                    reason: "FIRST_SOLVER",
                    relatedEntityId: fsTaskId,
                },
                select: { id: true },
            });

            if (existingAward) {
                throw new Error(
                    `First Solver bonus for "${fsTask.title}" has already been awarded.`
                );
            }

            if (fsTask.firstSolverClosed) {
                throw new Error(
                    `First Solver bonus for "${fsTask.title}" is closed and cannot be awarded.`
                );
            }

            const context = await getTaskFirstSolverContext(tx, fsTaskId, now);
            if (
                context.suggestion.status !== "CANDIDATE" ||
                context.suggestion.suggestedStudentId !== input.studentId
            ) {
                throw new Error(
                    `This student is not the current earliest eligible First Solver candidate for "${fsTask.title}".`
                );
            }
        }

        const taskResults: FinalizeWeekGradingResult["taskResults"] = [];
        let positiveSum = 0;
        let allTasksSubmitted = true;

        for (const task of txWeek.tasks) {
            const submission = submissionByTask.get(task.id);
            const grade = submission?.taskGrade;
            const noSubmission = !submission;
            const markedInvalid = grade?.markedInvalid ?? false;

            if (noSubmission || markedInvalid) {
                allTasksSubmitted = false;
                taskResults.push({
                    taskId: task.id,
                    rubricPoints: null,
                    bonusPoints: 0,
                    firstSolverPoints: 0,
                    penaltyPoints: NOT_SUBMITTED_PENALTY,
                });
                continue;
            }

            const rubricPoints = grade
                ? grade.fieldScores.reduce((sum, f) => sum + f.awardedPoints, 0)
                : 0;
            const bonusPoints = task.isBonus ? BONUS_TASK_POINTS : 0;
            const firstSolverPoints = firstSolverSet.has(task.id)
                ? FIRST_SOLVER_POINTS
                : 0;

            positiveSum += rubricPoints + bonusPoints + firstSolverPoints;

            taskResults.push({
                taskId: task.id,
                rubricPoints,
                bonusPoints,
                firstSolverPoints,
                penaltyPoints: 0,
            });
        }

        const finishAllBonusApplied = allTasksSubmitted && txWeek.tasks.length > 0;
        if (finishAllBonusApplied) {
            positiveSum += FINISH_ALL_BONUS;
        }

        const penaltySum = taskResults.reduce((sum, r) => sum + r.penaltyPoints, 0);

        // Halving applies ONCE to the summed positive total for the whole batch.
        const appliedPositive = wasHalvedDueToLateResource
            ? Math.floor(positiveSum / 2)
            : positiveSum;

        for (const task of txWeek.tasks) {
            let submission = submissionByTask.get(task.id);
            if (!submission) {
                const createdSub = await tx.submission.upsert({
                    where: {
                        studentId_taskId: {
                            studentId: input.studentId,
                            taskId: task.id,
                        },
                    },
                    create: {
                        studentId: input.studentId,
                        taskId: task.id,
                        mode: task.type === "EXTERNAL" ? "EXTERNAL" : (task.allowedSubmissionMode || "TEXT"),
                        status: "SUBMITTED",
                        isLocked: true,
                    },
                    update: {
                        status: "SUBMITTED",
                        isLocked: true,
                    },
                });
                submission = {
                    id: createdSub.id,
                    taskId: task.id,
                    mode: createdSub.mode,
                    fileUrl: createdSub.fileUrl,
                    externalLink: createdSub.externalLink,
                    textContent: createdSub.textContent,
                    lastSavedAt: createdSub.lastSavedAt,
                    taskGrade: null,
                };
            } else {
                // Note: lastSavedAt is intentionally untouched here.
                await tx.submission.update({
                    where: { id: submission.id },
                    data: {
                        status: "SUBMITTED",
                        isLocked: true,
                    },
                });
            }

            const taskResult = taskResults.find((r) => r.taskId === task.id)!;
            const totalPoints =
                taskResult.rubricPoints !== null
                    ? taskResult.rubricPoints +
                      taskResult.bonusPoints +
                      taskResult.firstSolverPoints
                    : -NOT_SUBMITTED_PENALTY;

            await tx.taskGrade.upsert({
                where: { submissionId: submission.id },
                create: {
                    submissionId: submission.id,
                    gradedBy: input.gradedBy,
                    totalPoints,
                    finalizedAt: now,
                    markedInvalid: taskResult.rubricPoints === null,
                },
                update: {
                    totalPoints,
                    finalizedAt: now,
                    markedInvalid: taskResult.rubricPoints === null,
                },
            });
        }

        // Lock student week deliverable permanently
        await tx.weekResourceSubmission.upsert({
            where: {
                studentId_weekId: {
                    studentId: input.studentId,
                    weekId: week.id,
                },
            },
            create: {
                studentId: input.studentId,
                weekId: week.id,
                status: "REJECTED",
                lockedAt: now,
            },
            update: {
                lockedAt: resource?.lockedAt ?? now,
            },
        });

        let positiveRemaining = appliedPositive;
        const positiveComponents: {
            reason: "RUBRIC_GRADING" | "BONUS_TASK_SOLVED" | "FIRST_SOLVER" | "FINISH_ALL_TASKS";
            amount: number;
            relatedEntityId: string;
            idempotencyKey: string;
        }[] = [];

        for (const taskResult of taskResults) {
            if (taskResult.rubricPoints !== null && taskResult.rubricPoints > 0) {
                positiveComponents.push({
                    reason: "RUBRIC_GRADING",
                    amount: taskResult.rubricPoints,
                    relatedEntityId: taskResult.taskId,
                    idempotencyKey: `RUBRIC_GRADING:${input.studentId}:${taskResult.taskId}`,
                });
            }
            if (taskResult.bonusPoints > 0) {
                positiveComponents.push({
                    reason: "BONUS_TASK_SOLVED",
                    amount: taskResult.bonusPoints,
                    relatedEntityId: taskResult.taskId,
                    idempotencyKey: `BONUS_TASK_SOLVED:${input.studentId}:${taskResult.taskId}`,
                });
            }
            if (taskResult.firstSolverPoints > 0) {
                positiveComponents.push({
                    reason: "FIRST_SOLVER",
                    amount: taskResult.firstSolverPoints,
                    relatedEntityId: taskResult.taskId,
                    idempotencyKey: getFirstSolverIdempotencyKey(taskResult.taskId),
                });
            }
        }
        if (finishAllBonusApplied) {
            positiveComponents.push({
                reason: "FINISH_ALL_TASKS",
                amount: FINISH_ALL_BONUS,
                relatedEntityId: week.id,
                idempotencyKey: `FINISH_ALL_TASKS:${input.studentId}:${week.id}`,
            });
        }

        if (!wasHalvedDueToLateResource) {
            for (const component of positiveComponents) {
                await applySTChange(
                    {
                        track: "BEGINNER",
                        studentId: input.studentId,
                        weekId: week.id,
                        type: "REWARD",
                        reason: component.reason,
                        amount: component.amount,
                        relatedEntityId: component.relatedEntityId,
                        wasHalvedDueToLateResource: false,
                        idempotencyKey: component.idempotencyKey,
                    },
                    tx
                );
            }
        } else {
            for (let i = 0; i < positiveComponents.length; i++) {
                const component = positiveComponents[i];
                const isLast = i === positiveComponents.length - 1;
                const halved = Math.floor(component.amount / 2);
                const scaledAmount = isLast ? positiveRemaining : halved;
                positiveRemaining -= scaledAmount;

                if (scaledAmount > 0) {
                    await applySTChange(
                        {
                            track: "BEGINNER",
                            studentId: input.studentId,
                            weekId: week.id,
                            type: "REWARD",
                            reason: component.reason,
                            amount: scaledAmount,
                            relatedEntityId: component.relatedEntityId,
                            wasHalvedDueToLateResource: true,
                            idempotencyKey: component.idempotencyKey,
                        },
                        tx
                    );
                }
            }
        }

        for (const taskResult of taskResults) {
            if (taskResult.penaltyPoints > 0) {
                // Penalty is never halved.
                await applySTChange(
                    {
                        track: "BEGINNER",
                        studentId: input.studentId,
                        weekId: week.id,
                        type: "PENALTY",
                        reason: "TASK_NOT_SUBMITTED",
                        amount: taskResult.penaltyPoints,
                        relatedEntityId: taskResult.taskId,
                        wasHalvedDueToLateResource: false,
                        idempotencyKey: `TASK_NOT_SUBMITTED:${input.studentId}:${taskResult.taskId}`,
                    },
                    tx
                );
            }
        }

        const totalStDelta = appliedPositive - penaltySum;

        const student = await tx.student.findUniqueOrThrow({
            where: { id: input.studentId },
            select: { beginnerSt: true },
        });

        return {
            studentId: input.studentId,
            weekId: week.id,
            finalizedAt: now,
            wasHalvedDueToLateResource,
            taskResults,
            finishAllBonusApplied,
            totalStDelta,
            beginnerStBalance: student.beginnerSt ?? 0,
        };
    }, { timeout: 15000 });
}