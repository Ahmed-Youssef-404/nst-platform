// src/lib/auth/__tests__/delete-student.test.ts
// Focused test suite for permanent Student Hard Delete:
//   - Storage discovery (current, legacy, orphaned, historical groups, pagination,
//     prefix-collision safety, shared-reference guard)
//   - Supabase Auth paginated lookup (page > 1, ambiguity, role check, missing user)
//   - Database cascades across all direct & indirect child tables
//   - Failure handling & safe idempotent retries
//   - First Solver preservation (Task.firstSolverClosed) across every code path
//
// Run with: npx tsx src/lib/auth/__tests__/delete-student.test.ts

import assert from "node:assert";
import type { PrismaClient } from "@/generated/prisma/client";
import {
    deleteStudent,
    isPathOwnedByStudent,
    extractWeekResourceStoragePath,
    type AuthAdminClient,
    type StorageBucketClient,
    type StorageListEntry,
} from "@/lib/auth/delete-student";
import {
    rankTaskFirstSolverCandidates,
    computeTaskFirstSolverSuggestions,
    getTaskFirstSolverContext,
    confirmTaskFirstSolver,
} from "@/lib/submissions/first-solver";
import { gradeSubmission } from "@/lib/st-economy/instructor-events";
import { finalizeWeekGrading } from "@/lib/weeks/grade-week";

// ============================================================================
// Lightweight In-Memory Doubles (no external network or DB required)
// ============================================================================

interface FakeAuthUser {
    id: string;
    email: string;
    app_metadata: Record<string, unknown>;
}

function createFakeAuthAdmin(
    users: FakeAuthUser[],
    options?: {
        pageSize?: number;
        failList?: boolean;
        failDelete?: boolean;
    }
): {
    client: AuthAdminClient;
    deletedIds: string[];
    listCalls: number;
} {
    const pageSize = options?.pageSize ?? 2;
    const deletedIds: string[] = [];
    let listCalls = 0;

    const client: AuthAdminClient = {
        listUsers: async (params) => {
            listCalls++;
            if (options?.failList) {
                return {
                    data: { users: [], nextPage: null, lastPage: 0 },
                    error: { message: "Auth list outage" },
                };
            }
            const page = params?.page ?? 1;
            const effectiveSize = Math.min(params?.perPage ?? 1000, pageSize);
            const start = (page - 1) * effectiveSize;
            const slice = users.slice(start, start + effectiveSize);
            const lastPage = Math.max(1, Math.ceil(users.length / effectiveSize));
            const nextPage = page < lastPage ? page + 1 : null;
            return {
                data: { users: slice, nextPage, lastPage },
                error: null,
            };
        },
        deleteUser: async (id, shouldSoftDelete) => {
            assert.strictEqual(
                shouldSoftDelete,
                false,
                "deleteUser must perform permanent hard delete (shouldSoftDelete = false)"
            );
            if (options?.failDelete) {
                return { data: null, error: { message: "Auth delete outage" } };
            }
            deletedIds.push(id);
            const idx = users.findIndex((u) => u.id === id);
            if (idx >= 0) users.splice(idx, 1);
            return { data: { user: { id } }, error: null };
        },
    };

    return { client, deletedIds, get listCalls() { return listCalls; } };
}

function createFakeStorage(
    objects: Set<string>,
    options?: {
        failListPrefix?: string;
        failRemove?: boolean;
    }
): {
    client: StorageBucketClient;
    removedBatches: string[][];
} {
    const removedBatches: string[][] = [];

    const client: StorageBucketClient = {
        list: async (path = "", opts) => {
            if (
                options?.failListPrefix !== undefined &&
                path === options.failListPrefix
            ) {
                return { data: null, error: { message: "Storage list outage" } };
            }

            const normalizedPrefix = path.replace(/^\/+|\/+$/g, "");
            const prefixWithSlash = normalizedPrefix ? `${normalizedPrefix}/` : "";
            const seenFolders = new Set<string>();
            const entries: StorageListEntry[] = [];

            for (const key of Array.from(objects).sort()) {
                if (prefixWithSlash && !key.startsWith(prefixWithSlash)) {
                    continue;
                }
                const remainder = prefixWithSlash
                    ? key.slice(prefixWithSlash.length)
                    : key;
                if (!remainder) continue;
                const slashIdx = remainder.indexOf("/");
                if (slashIdx >= 0) {
                    const folderName = remainder.slice(0, slashIdx);
                    if (!seenFolders.has(folderName)) {
                        seenFolders.add(folderName);
                        entries.push({ name: folderName, id: null });
                    }
                } else {
                    entries.push({ name: remainder, id: `obj-${key}` });
                }
            }

            entries.sort((a, b) => a.name.localeCompare(b.name));
            const offset = opts?.offset ?? 0;
            const limit = opts?.limit ?? 100;
            return {
                data: entries.slice(offset, offset + limit),
                error: null,
            };
        },
        remove: async (paths) => {
            if (options?.failRemove) {
                return { data: null, error: { message: "Storage remove outage" } };
            }
            removedBatches.push([...paths]);
            for (const p of paths) {
                objects.delete(p);
            }
            return { data: paths.map((name) => ({ name })), error: null };
        },
    };

    return { client, removedBatches };
}

interface FakeStudent {
    id: string;
    email: string;
    name: string;
    groupId: string;
    avgSt: number;
    beginnerSt: number | null;
}

interface FakeTask {
    id: string;
    title: string;
    type: "INTERNAL" | "EXTERNAL";
    deadline: Date;
    isBonus: boolean;
    weekId: string | null;
    sessionId: string | null;
    allowedSubmissionMode: "FILE" | "LINK" | "TEXT" | null;
    firstSolverClosed: boolean;
    createdAt: Date;
}

interface FakeSubmission {
    id: string;
    studentId: string;
    taskId: string;
    mode: "FILE" | "LINK" | "TEXT" | "EXTERNAL";
    fileUrl: string | null;
    externalLink: string | null;
    textContent: string | null;
    lastSavedAt: Date | null;
    createdAt: Date;
    gradedAt: Date | null;
    understandingScore: number | null;
    approachScore: number | null;
    correctnessScore: number | null;
    implementationScore: number | null;
}

interface FakeSTTx {
    id: string;
    studentId: string;
    levelId: string | null;
    weekId: string | null;
    type: "REWARD" | "PENALTY";
    reason: string;
    amount: number;
    relatedEntityId: string | null;
    idempotencyKey: string | null;
    wasHalvedDueToLateResource: boolean;
}

interface FakeStore {
    students: Map<string, FakeStudent>;
    tasks: Map<string, FakeTask>;
    weeks: Map<string, { id: string; groupId: string; endDate: Date }>;
    sessions: Map<string, { id: string; levelId: string }>;
    levels: Map<string, { id: string; groupId: string }>;
    instructorGroups: Set<string>;
    submissions: Map<string, FakeSubmission>;
    taskGrades: Map<string, { id: string; submissionId: string; markedInvalid: boolean; totalPoints: number | null; finalizedAt: Date | null }>;
    taskGradeFields: Map<string, { id: string; taskGradeId: string; rubricFieldId: string; awardedPoints: number }>;
    submissionActivityReviews: Map<string, { submissionId: string }>;
    weekResources: Map<string, { id: string; studentId: string; weekId: string; type: "FILE" | "DRIVE_LINK" | null; fileUrl: string | null; driveUrl: string | null; status: "PENDING" | "ACCEPTED" | "REJECTED"; lockedAt: Date | null }>;
    stTransactions: Map<string, FakeSTTx>;
    hintUnlocks: Map<string, { id: string; studentId: string }>;
    attendance: Map<string, { id: string; studentId: string }>;
    sessionFeedbacks: Map<string, { id: string; studentId: string }>;
    levelStBalances: Map<string, { id: string; studentId: string; levelId: string; balance: number }>;
    studentInventory: Map<string, { id: string; studentId: string }>;
    studentItemColors: Map<string, { id: string; studentId: string }>;
    suspensionWindows: Map<string, { id: string; studentId: string }>;
}

function emptyStore(): FakeStore {
    return {
        students: new Map(),
        tasks: new Map(),
        weeks: new Map(),
        sessions: new Map(),
        levels: new Map(),
        instructorGroups: new Set(),
        submissions: new Map(),
        taskGrades: new Map(),
        taskGradeFields: new Map(),
        submissionActivityReviews: new Map(),
        weekResources: new Map(),
        stTransactions: new Map(),
        hintUnlocks: new Map(),
        attendance: new Map(),
        sessionFeedbacks: new Map(),
        levelStBalances: new Map(),
        studentInventory: new Map(),
        studentItemColors: new Map(),
        suspensionWindows: new Map(),
    };
}

function cascadeDeleteStudent(store: FakeStore, studentId: string) {
    store.students.delete(studentId);

    const removedSubIds = new Set<string>();
    for (const [id, sub] of store.submissions) {
        if (sub.studentId === studentId) {
            removedSubIds.add(id);
            store.submissions.delete(id);
        }
    }

    const removedGradeIds = new Set<string>();
    for (const [id, g] of store.taskGrades) {
        if (removedSubIds.has(g.submissionId)) {
            removedGradeIds.add(id);
            store.taskGrades.delete(id);
        }
    }
    for (const [id, gf] of store.taskGradeFields) {
        if (removedGradeIds.has(gf.taskGradeId)) {
            store.taskGradeFields.delete(id);
        }
    }
    for (const [id, rev] of store.submissionActivityReviews) {
        if (removedSubIds.has(rev.submissionId)) {
            store.submissionActivityReviews.delete(id);
        }
    }
    for (const [id, r] of store.weekResources) {
        if (r.studentId === studentId) store.weekResources.delete(id);
    }
    for (const [id, t] of store.stTransactions) {
        if (t.studentId === studentId) store.stTransactions.delete(id);
    }
    for (const [id, h] of store.hintUnlocks) {
        if (h.studentId === studentId) store.hintUnlocks.delete(id);
    }
    for (const [id, a] of store.attendance) {
        if (a.studentId === studentId) store.attendance.delete(id);
    }
    for (const [id, f] of store.sessionFeedbacks) {
        if (f.studentId === studentId) store.sessionFeedbacks.delete(id);
    }
    for (const [id, b] of store.levelStBalances) {
        if (b.studentId === studentId) store.levelStBalances.delete(id);
    }
    for (const [id, i] of store.studentInventory) {
        if (i.studentId === studentId) store.studentInventory.delete(id);
    }
    for (const [id, c] of store.studentItemColors) {
        if (c.studentId === studentId) store.studentItemColors.delete(id);
    }
    for (const [id, w] of store.suspensionWindows) {
        if (w.studentId === studentId) store.suspensionWindows.delete(id);
    }
}

function createFakePrisma(
    store: FakeStore,
    options?: { failDeleteStudent?: boolean }
): PrismaClient {
    const hydrateTask = (task: FakeTask) => {
        const week = task.weekId ? store.weeks.get(task.weekId) ?? null : null;
        const session = task.sessionId ? store.sessions.get(task.sessionId) ?? null : null;
        const level = session ? store.levels.get(session.levelId) ?? null : null;
        return {
            ...task,
            week,
            session: session ? { ...session, level } : null,
            rubricFields: [],
        };
    };

    const hydrateSubmission = (sub: FakeSubmission) => {
        const task = store.tasks.get(sub.taskId);
        const student = store.students.get(sub.studentId)!;
        const tg =
            Array.from(store.taskGrades.values()).find(
                (g) => g.submissionId === sub.id
            ) ?? null;
        const fieldScores = tg
            ? Array.from(store.taskGradeFields.values()).filter(
                  (f) => f.taskGradeId === tg.id
              )
            : [];
        return {
            ...sub,
            task: task ? hydrateTask(task) : null,
            student,
            taskGrade: tg ? { ...tg, fieldScores } : null,
        };
    };

    const client = {
        $queryRaw: async () => [],
        $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
            return fn(client);
        },
        student: {
            findUnique: async ({ where }: { where: { id: string } }) => {
                const s = store.students.get(where.id);
                if (!s) return null;
                return {
                    ...s,
                    submissions: Array.from(store.submissions.values()).filter(
                        (sub) => sub.studentId === s.id
                    ),
                    weekResourceSubmissions: Array.from(
                        store.weekResources.values()
                    ).filter((r) => r.studentId === s.id),
                };
            },
            delete: async ({ where }: { where: { id: string } }) => {
                if (options?.failDeleteStudent) {
                    throw new Error("DB delete constraint failure");
                }
                const s = store.students.get(where.id);
                if (!s) throw new Error("Student not found");
                cascadeDeleteStudent(store, where.id);
                return s;
            },
        },
        instructorGroup: {
            findUnique: async ({
                where,
            }: {
                where: {
                    instructorId_groupId: {
                        instructorId: string;
                        groupId: string;
                    };
                };
            }) => {
                const key = `${where.instructorId_groupId.instructorId}:${where.instructorId_groupId.groupId}`;
                return store.instructorGroups.has(key)
                    ? {
                          instructorId: where.instructorId_groupId.instructorId,
                          groupId: where.instructorId_groupId.groupId,
                      }
                    : null;
            },
        },
        week: {
            findUnique: async ({ where }: { where: { id: string } }) => {
                const w = store.weeks.get(where.id);
                if (!w) return null;
                return {
                    ...w,
                    tasks: Array.from(store.tasks.values()).filter(
                        (t) => t.weekId === w.id
                    ),
                };
            },
        },
        task: {
            findUnique: async ({ where }: { where: { id: string } }) => {
                const t = store.tasks.get(where.id);
                return t ? hydrateTask(t) : null;
            },
            updateMany: async ({
                where,
                data,
            }: {
                where: { id: { in: string[] } };
                data: { firstSolverClosed?: boolean };
            }) => {
                let count = 0;
                for (const id of where.id.in) {
                    const t = store.tasks.get(id);
                    if (t && data.firstSolverClosed !== undefined) {
                        t.firstSolverClosed = data.firstSolverClosed;
                        count++;
                    }
                }
                return { count };
            },
        },
        submission: {
            findUnique: async ({
                where,
            }: {
                where: {
                    id?: string;
                    studentId_taskId?: { studentId: string; taskId: string };
                };
            }) => {
                if (where.id) {
                    const s = store.submissions.get(where.id);
                    return s ? hydrateSubmission(s) : null;
                }
                if (where.studentId_taskId) {
                    const found = Array.from(store.submissions.values()).find(
                        (s) =>
                            s.studentId === where.studentId_taskId!.studentId &&
                            s.taskId === where.studentId_taskId!.taskId
                    );
                    return found ? hydrateSubmission(found) : null;
                }
                return null;
            },
            findUniqueOrThrow: async (args: {
                where: {
                    id?: string;
                    studentId_taskId?: { studentId: string; taskId: string };
                };
            }) => {
                const row = await client.submission.findUnique(args);
                if (!row) throw new Error("Submission not found");
                return row;
            },
            findMany: async ({
                where,
            }: {
                where?: {
                    studentId?: string | { not: string };
                    taskId?: { in: string[] };
                    fileUrl?: { in: string[] };
                    mode?: { not: string };
                    lastSavedAt?: { not: null };
                    student?: { groupId: string };
                };
            }) => {
                return Array.from(store.submissions.values())
                    .filter((sub) => {
                        if (where?.studentId) {
                            if (typeof where.studentId === "string") {
                                if (sub.studentId !== where.studentId) return false;
                            } else if (sub.studentId === where.studentId.not) {
                                return false;
                            }
                        }
                        if (where?.taskId && !where.taskId.in.includes(sub.taskId)) {
                            return false;
                        }
                        if (
                            where?.fileUrl &&
                            (!sub.fileUrl || !where.fileUrl.in.includes(sub.fileUrl))
                        ) {
                            return false;
                        }
                        if (where?.mode && sub.mode === where.mode.not) {
                            return false;
                        }
                        if (where?.lastSavedAt && sub.lastSavedAt === null) {
                            return false;
                        }
                        if (where?.student?.groupId) {
                            const st = store.students.get(sub.studentId);
                            if (st?.groupId !== where.student.groupId) return false;
                        }
                        return true;
                    })
                    .map((sub) => hydrateSubmission(sub));
            },
        },
        weekResourceSubmission: {
            findUnique: async ({
                where,
            }: {
                where: { studentId_weekId: { studentId: string; weekId: string } };
            }) => {
                return (
                    Array.from(store.weekResources.values()).find(
                        (r) =>
                            r.studentId === where.studentId_weekId.studentId &&
                            r.weekId === where.studentId_weekId.weekId
                    ) ?? null
                );
            },
            findMany: async ({
                where,
            }: {
                where?: {
                    studentId?: { not: string };
                    fileUrl?: { in: string[] };
                };
            }) => {
                return Array.from(store.weekResources.values()).filter((r) => {
                    if (
                        where?.studentId?.not &&
                        r.studentId === where.studentId.not
                    ) {
                        return false;
                    }
                    if (
                        where?.fileUrl &&
                        (!r.fileUrl || !where.fileUrl.in.includes(r.fileUrl))
                    ) {
                        return false;
                    }
                    return true;
                });
            },
        },
        sTTransaction: {
            findFirst: async ({
                where,
            }: {
                where?: {
                    reason?: string;
                    relatedEntityId?: string;
                    studentId?: string;
                };
            }) => {
                return (
                    Array.from(store.stTransactions.values()).find((t) => {
                        if (where?.reason && t.reason !== where.reason) return false;
                        if (
                            where?.relatedEntityId &&
                            t.relatedEntityId !== where.relatedEntityId
                        ) {
                            return false;
                        }
                        if (where?.studentId && t.studentId !== where.studentId) {
                            return false;
                        }
                        return true;
                    }) ?? null
                );
            },
            findMany: async ({
                where,
            }: {
                where?: {
                    studentId?: string;
                    reason?: string | { in: string[] };
                    relatedEntityId?: { in: string[] } | { not: null };
                };
            }) => {
                return Array.from(store.stTransactions.values())
                    .filter((t) => {
                        if (where?.studentId && t.studentId !== where.studentId) {
                            return false;
                        }
                        if (where?.reason) {
                            if (typeof where.reason === "string") {
                                if (t.reason !== where.reason) return false;
                            } else if (!where.reason.in.includes(t.reason)) {
                                return false;
                            }
                        }
                        if (where?.relatedEntityId) {
                            if ("in" in where.relatedEntityId) {
                                if (
                                    !t.relatedEntityId ||
                                    !where.relatedEntityId.in.includes(
                                        t.relatedEntityId
                                    )
                                ) {
                                    return false;
                                }
                            } else if (t.relatedEntityId === null) {
                                return false;
                            }
                        }
                        return true;
                    })
                    .map((t) => ({
                        ...t,
                        student: store.students.get(t.studentId) ?? { name: "Unknown" },
                    }));
            },
        },
    };

    return client as unknown as PrismaClient;
}

// ============================================================================
// Tests
// ============================================================================

async function runTests() {
    console.log("Running Student Hard Delete Test Suite...\n");

    // ------------------------------------------------------------------
    // 1. Path ownership & exact segment matching (NST10 vs NST100)
    // ------------------------------------------------------------------
    assert.strictEqual(isPathOwnedByStudent("task1/NST10/submission.pdf", "NST10"), true);
    assert.strictEqual(isPathOwnedByStudent("task1/NST100/submission.pdf", "NST10"), false);
    assert.strictEqual(isPathOwnedByStudent("week-resources/w1/NST10/resource.pdf", "NST10"), true);
    assert.strictEqual(isPathOwnedByStudent("week-resources/w1/NST100/resource.pdf", "NST10"), false);
    assert.strictEqual(isPathOwnedByStudent("task1/NST10/../NST100/a.pdf", "NST10"), false);
    assert.strictEqual(
        extractWeekResourceStoragePath(
            "https://proj.supabase.co/storage/v1/object/sign/submissions/week-resources/w1/NST10/resource.pdf?token=abc"
        ),
        "week-resources/w1/NST10/resource.pdf"
    );
    assert.strictEqual(
        extractWeekResourceStoragePath("task1/NST10/submission.pdf"),
        null
    );
    console.log("PASS 1: Exact path ownership and prefix-collision safety");

    // ------------------------------------------------------------------
    // 2. Full successful delete: hashed + legacy + orphan + week resources
    //    + historical group folders + Auth on page > 1 + all cascades
    // ------------------------------------------------------------------
    {
        const store = emptyStore();
        store.students.set("NST10", {
            id: "NST10",
            email: "Target@NST.dev",
            name: "Target Student",
            groupId: "g-current",
            avgSt: 60,
            beginnerSt: 55,
        });
        store.students.set("NST100", {
            id: "NST100",
            email: "other@nst.dev",
            name: "Other Student",
            groupId: "g-current",
            avgSt: 50,
            beginnerSt: null,
        });
        store.submissions.set("sub-target-cur", {
            id: "sub-target-cur",
            studentId: "NST10",
            taskId: "task-cur",
            mode: "FILE",
            fileUrl: "task-cur/NST10/submission-abcdef0123456789.pdf",
            externalLink: null,
            textContent: null,
            lastSavedAt: new Date("2026-01-01T10:00:00Z"),
            createdAt: new Date("2026-01-01T10:00:00Z"),
            gradedAt: null,
            understandingScore: null,
            approachScore: null,
            correctnessScore: null,
            implementationScore: null,
        });
        store.submissions.set("sub-other", {
            id: "sub-other",
            studentId: "NST100",
            taskId: "task-cur",
            mode: "FILE",
            fileUrl: "task-cur/NST100/submission-1111111111111111.pdf",
            externalLink: null,
            textContent: null,
            lastSavedAt: new Date("2026-01-01T11:00:00Z"),
            createdAt: new Date("2026-01-01T11:00:00Z"),
            gradedAt: null,
            understandingScore: null,
            approachScore: null,
            correctnessScore: null,
            implementationScore: null,
        });
        store.weekResources.set("wr-target", {
            id: "wr-target",
            studentId: "NST10",
            weekId: "week-old-group",
            type: "FILE",
            fileUrl: "week-resources/week-old-group/NST10/resource.zip",
            driveUrl: null,
            status: "ACCEPTED",
            lockedAt: null,
        });
        // Indirect + direct cascade records
        store.taskGrades.set("tg-1", { id: "tg-1", submissionId: "sub-target-cur", markedInvalid: false, totalPoints: 8, finalizedAt: new Date() });
        store.taskGradeFields.set("tgf-1", { id: "tgf-1", taskGradeId: "tg-1", rubricFieldId: "rf-1", awardedPoints: 8 });
        store.submissionActivityReviews.set("sub-target-cur", { submissionId: "sub-target-cur" });
        store.hintUnlocks.set("hu-1", { id: "hu-1", studentId: "NST10" });
        store.attendance.set("att-1", { id: "att-1", studentId: "NST10" });
        store.sessionFeedbacks.set("sf-1", { id: "sf-1", studentId: "NST10" });
        store.levelStBalances.set("lsb-1", { id: "lsb-1", studentId: "NST10", levelId: "lvl-1", balance: 60 });
        store.studentInventory.set("inv-1", { id: "inv-1", studentId: "NST10" });
        store.studentItemColors.set("col-1", { id: "col-1", studentId: "NST10" });
        store.suspensionWindows.set("sw-1", { id: "sw-1", studentId: "NST10" });
        store.stTransactions.set("tx-1", {
            id: "tx-1",
            studentId: "NST10",
            levelId: "lvl-1",
            weekId: null,
            type: "REWARD",
            reason: "ATTENDANCE",
            amount: 10,
            relatedEntityId: "s-1",
            idempotencyKey: null,
            wasHalvedDueToLateResource: false,
        });

        const storageObjects = new Set<string>([
            "task-cur/NST10/submission-abcdef0123456789.pdf", // DB current hashed
            "task-cur/NST10/submission-oldorphan0000000.pdf", // orphaned hashed
            "task-historical-group/NST10/submission.pdf", // legacy + historical group
            "week-resources/week-old-group/NST10/resource.zip", // DB week resource
            "week-resources/week-old-group/NST10/resource.pdf", // orphaned old ext
            "task-cur/NST100/submission-1111111111111111.pdf", // prefix collision sibling!
            "week-resources/week-old-group/NST100/resource.pdf", // prefix collision sibling!
        ]);
        const storage = createFakeStorage(storageObjects);

        const authUsers: FakeAuthUser[] = [
            { id: "u-1", email: "a@nst.dev", app_metadata: { role: "student" } },
            { id: "u-2", email: "b@nst.dev", app_metadata: { role: "instructor" } },
            { id: "u-3", email: "c@nst.dev", app_metadata: { role: "student" } },
            { id: "u-4", email: "d@nst.dev", app_metadata: { role: "student" } },
            { id: "u-target", email: "target@nst.dev", app_metadata: { role: "student" } }, // page 3!
        ];
        const auth = createFakeAuthAdmin(authUsers, { pageSize: 2 });

        const result = await deleteStudent("NST10", {
            prisma: createFakePrisma(store),
            authAdmin: auth.client,
            storage: storage.client,
        });

        assert.strictEqual(result.studentId, "NST10");
        assert.strictEqual(result.deletedAuthUserId, "u-target");
        assert.strictEqual(auth.listCalls, 3, "Must paginate across all Auth pages");
        assert.deepStrictEqual(auth.deletedIds, ["u-target"]);
        assert.deepStrictEqual(result.warnings, []);
        assert.strictEqual(result.deletedStoragePaths.length, 5);
        assert.strictEqual(storageObjects.has("task-cur/NST100/submission-1111111111111111.pdf"), true);
        assert.strictEqual(storageObjects.has("week-resources/week-old-group/NST100/resource.pdf"), true);
        assert.strictEqual(storageObjects.size, 2);

        // Verify cascades & untouched sibling
        assert.strictEqual(store.students.has("NST10"), false);
        assert.strictEqual(store.students.has("NST100"), true);
        assert.strictEqual(store.submissions.size, 1);
        assert.strictEqual(store.taskGrades.size, 0);
        assert.strictEqual(store.taskGradeFields.size, 0);
        assert.strictEqual(store.submissionActivityReviews.size, 0);
        assert.strictEqual(store.weekResources.size, 0);
        assert.strictEqual(store.stTransactions.size, 0);
        assert.strictEqual(store.hintUnlocks.size, 0);
        assert.strictEqual(store.attendance.size, 0);
        assert.strictEqual(store.sessionFeedbacks.size, 0);
        assert.strictEqual(store.levelStBalances.size, 0);
        assert.strictEqual(store.studentInventory.size, 0);
        assert.strictEqual(store.studentItemColors.size, 0);
        assert.strictEqual(store.suspensionWindows.size, 0);
        console.log("PASS 2: Full deletion across Storage, Auth (page 3), and all DB cascades");
    }

    // ------------------------------------------------------------------
    // 3. Invalid ID, missing student, missing Auth warning, empty student
    // ------------------------------------------------------------------
    {
        const store = emptyStore();
        const prisma = createFakePrisma(store);
        const auth = createFakeAuthAdmin([]);
        const storage = createFakeStorage(new Set());

        for (const badId of ["", "   ", "NST/10", "NST\\10", "NST..10", " NST10"]) {
            await assert.rejects(
                () => deleteStudent(badId, { prisma, authAdmin: auth.client, storage: storage.client }),
                /Invalid student ID/
            );
        }

        await assert.rejects(
            () => deleteStudent("MISSING1", { prisma, authAdmin: auth.client, storage: storage.client }),
            /not found/
        );

        // Student with no data & no Auth account -> succeeds with warning
        store.students.set("EMPTY1", {
            id: "EMPTY1",
            email: "empty@nst.dev",
            name: "Empty",
            groupId: "g1",
            avgSt: 50,
            beginnerSt: null,
        });
        const res = await deleteStudent("EMPTY1", { prisma, authAdmin: auth.client, storage: storage.client });
        assert.strictEqual(res.deletedAuthUserId, null);
        assert.strictEqual(res.warnings.length, 1);
        assert.match(res.warnings[0], /No matching Supabase Auth account/);
        assert.strictEqual(store.students.has("EMPTY1"), false);
        console.log("PASS 3: Input validation, missing student, and no-Auth warning path");
    }

    // ------------------------------------------------------------------
    // 4. Shared DB reference safety check
    // ------------------------------------------------------------------
    {
        const store = emptyStore();
        store.students.set("S1", { id: "S1", email: "s1@nst.dev", name: "S1", groupId: "g1", avgSt: 50, beginnerSt: null });
        store.students.set("S2", { id: "S2", email: "s2@nst.dev", name: "S2", groupId: "g1", avgSt: 50, beginnerSt: null });
        store.submissions.set("sub1", {
            id: "sub1", studentId: "S1", taskId: "t1", mode: "FILE",
            fileUrl: "t1/S1/submission-shared.pdf", externalLink: null, textContent: null,
            lastSavedAt: new Date(), createdAt: new Date(), gradedAt: null,
            understandingScore: null, approachScore: null, correctnessScore: null, implementationScore: null,
        });
        store.submissions.set("sub2", {
            id: "sub2", studentId: "S2", taskId: "t1", mode: "FILE",
            fileUrl: "t1/S1/submission-shared.pdf", externalLink: null, textContent: null,
            lastSavedAt: new Date(), createdAt: new Date(), gradedAt: null,
            understandingScore: null, approachScore: null, correctnessScore: null, implementationScore: null,
        });
        const storageObjects = new Set(["t1/S1/submission-shared.pdf", "t1/S1/submission-only-s1.pdf"]);
        const storage = createFakeStorage(storageObjects);
        const auth = createFakeAuthAdmin([{ id: "u-s1", email: "s1@nst.dev", app_metadata: { role: "student" } }]);

        const res = await deleteStudent("S1", { prisma: createFakePrisma(store), authAdmin: auth.client, storage: storage.client });
        assert.strictEqual(storageObjects.has("t1/S1/submission-shared.pdf"), true, "Shared file must be preserved");
        assert.strictEqual(storageObjects.has("t1/S1/submission-only-s1.pdf"), false, "Exclusive file must be deleted");
        assert.ok(res.warnings.some((w) => w.includes("Preserved shared Storage file")));
        console.log("PASS 4: Shared Storage reference preserved");
    }

    // ------------------------------------------------------------------
    // 5. Ambiguous Auth email & non-student role abort without mutations
    // ------------------------------------------------------------------
    {
        const store = emptyStore();
        store.students.set("S1", { id: "S1", email: "dup@nst.dev", name: "S1", groupId: "g1", avgSt: 50, beginnerSt: null });
        const objects = new Set(["t1/S1/submission.pdf"]);
        const storage = createFakeStorage(objects);
        const dupAuth = createFakeAuthAdmin([
            { id: "u-1", email: "dup@nst.dev", app_metadata: { role: "student" } },
            { id: "u-x", email: "other@nst.dev", app_metadata: { role: "student" } },
            { id: "u-2", email: "DUP@nst.dev", app_metadata: { role: "student" } },
        ], { pageSize: 2 });

        await assert.rejects(
            () => deleteStudent("S1", { prisma: createFakePrisma(store), authAdmin: dupAuth.client, storage: storage.client }),
            /multiple Supabase Auth accounts/
        );
        assert.strictEqual(dupAuth.deletedIds.length, 0);
        assert.strictEqual(objects.size, 1);
        assert.strictEqual(store.students.has("S1"), true);

        const staffAuth = createFakeAuthAdmin([
            { id: "u-staff", email: "dup@nst.dev", app_metadata: { role: "instructor" } },
        ]);
        await assert.rejects(
            () => deleteStudent("S1", { prisma: createFakePrisma(store), authAdmin: staffAuth.client, storage: storage.client }),
            /not "student"/
        );
        assert.strictEqual(staffAuth.deletedIds.length, 0);
        assert.strictEqual(objects.size, 1);
        assert.strictEqual(store.students.has("S1"), true);
        console.log("PASS 5: Ambiguous email and non-student role abort cleanly");
    }

    // ------------------------------------------------------------------
    // 6. Failure handling & safe idempotent retries
    // ------------------------------------------------------------------
    {
        const store = emptyStore();
        store.students.set("S1", { id: "S1", email: "s1@nst.dev", name: "S1", groupId: "g1", avgSt: 50, beginnerSt: null });
        const objects = new Set(["t1/S1/submission.pdf"]);
        const authUsers = [{ id: "u-s1", email: "s1@nst.dev", app_metadata: { role: "student" } }];

        // Storage list failure
        await assert.rejects(
            () => deleteStudent("S1", {
                prisma: createFakePrisma(store),
                authAdmin: createFakeAuthAdmin(authUsers).client,
                storage: createFakeStorage(objects, { failListPrefix: "" }).client,
            }),
            /Failed to list Storage/
        );
        assert.strictEqual(store.students.has("S1"), true);
        assert.strictEqual(authUsers.length, 1);

        // Storage remove failure
        await assert.rejects(
            () => deleteStudent("S1", {
                prisma: createFakePrisma(store),
                authAdmin: createFakeAuthAdmin(authUsers).client,
                storage: createFakeStorage(objects, { failRemove: true }).client,
            }),
            /Failed to delete student Storage files/
        );
        assert.strictEqual(store.students.has("S1"), true);
        assert.strictEqual(authUsers.length, 1);

        // Auth delete failure AFTER Storage succeeded -> retry cleans up cleanly
        await assert.rejects(
            () => deleteStudent("S1", {
                prisma: createFakePrisma(store),
                authAdmin: createFakeAuthAdmin(authUsers, { failDelete: true }).client,
                storage: createFakeStorage(objects).client,
            }),
            /Failed to delete Supabase Auth account/
        );
        assert.strictEqual(objects.size, 0, "Storage already deleted");
        assert.strictEqual(authUsers.length, 1, "Auth untouched on error");
        assert.strictEqual(store.students.has("S1"), true, "DB preserved for retry");

        // DB delete failure AFTER Auth succeeded -> retry succeeds with warning
        await assert.rejects(
            () => deleteStudent("S1", {
                prisma: createFakePrisma(store, { failDeleteStudent: true }),
                authAdmin: createFakeAuthAdmin(authUsers).client,
                storage: createFakeStorage(objects).client,
            }),
            /Failed to delete student database record/
        );
        assert.strictEqual(authUsers.length, 0, "Auth deleted on retry");
        assert.strictEqual(store.students.has("S1"), true, "DB preserved on error");

        // Final retry completes cleanly
        const retryRes = await deleteStudent("S1", {
            prisma: createFakePrisma(store),
            authAdmin: createFakeAuthAdmin(authUsers).client,
            storage: createFakeStorage(objects).client,
        });
        assert.strictEqual(retryRes.deletedAuthUserId, null);
        assert.strictEqual(retryRes.warnings.length, 1);
        assert.strictEqual(store.students.has("S1"), false);

        // Duplicate call after completion fails cleanly
        await assert.rejects(
            () => deleteStudent("S1", {
                prisma: createFakePrisma(store),
                authAdmin: createFakeAuthAdmin(authUsers).client,
                storage: createFakeStorage(objects).client,
            }),
            /not found/
        );
        console.log("PASS 6: Storage/Auth/DB failures, safe retries, and duplicate calls");
    }

    // ------------------------------------------------------------------
    // 7. Missing env config fails cleanly when default clients are required
    // ------------------------------------------------------------------
    {
        const origKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
        delete process.env.SUPABASE_SERVICE_ROLE_KEY;
        try {
            await assert.rejects(
                () => deleteStudent("S1"),
                /missing required Supabase configuration/
            );
        } finally {
            if (origKey !== undefined) {
                process.env.SUPABASE_SERVICE_ROLE_KEY = origKey;
            }
        }
        console.log("PASS 7: Missing SUPABASE_SERVICE_ROLE_KEY fails cleanly");
    }

    // ------------------------------------------------------------------
    // 8. First Solver rule: deleting a winner closes ONLY their won tasks
    //    and blocks every First Solver path from awarding a replacement!
    // ------------------------------------------------------------------
    {
        const store = emptyStore();
        const deadline = new Date("2026-01-01T12:00:00Z");
        const afterDeadline = new Date("2026-01-02T12:00:00Z");

        store.levels.set("lvl-1", { id: "lvl-1", groupId: "g-int" });
        store.sessions.set("ses-1", { id: "ses-1", levelId: "lvl-1" });
        store.weeks.set("wk-1", { id: "wk-1", groupId: "g-beg", endDate: deadline });
        store.instructorGroups.add("inst-1:g-int");
        store.instructorGroups.add("inst-1:g-beg");

        store.students.set("WINNER_INT", { id: "WINNER_INT", email: "w1@nst.dev", name: "Winner Int", groupId: "g-int", avgSt: 60, beginnerSt: null });
        store.students.set("RUNNER_INT", { id: "RUNNER_INT", email: "r1@nst.dev", name: "Runner Int", groupId: "g-int", avgSt: 55, beginnerSt: null });
        store.students.set("WINNER_BEG", { id: "WINNER_BEG", email: "w2@nst.dev", name: "Winner Beg", groupId: "g-beg", avgSt: 50, beginnerSt: 60 });
        store.students.set("RUNNER_BEG", { id: "RUNNER_BEG", email: "r2@nst.dev", name: "Runner Beg", groupId: "g-beg", avgSt: 50, beginnerSt: 55 });

        store.tasks.set("t-won-int", { id: "t-won-int", title: "Won Int", type: "INTERNAL", deadline, isBonus: false, weekId: null, sessionId: "ses-1", allowedSubmissionMode: null, firstSolverClosed: false, createdAt: deadline });
        store.tasks.set("t-open-int", { id: "t-open-int", title: "Open Int", type: "INTERNAL", deadline, isBonus: false, weekId: null, sessionId: "ses-1", allowedSubmissionMode: null, firstSolverClosed: false, createdAt: deadline });
        store.tasks.set("t-won-beg", { id: "t-won-beg", title: "Won Beg", type: "INTERNAL", deadline, isBonus: false, weekId: "wk-1", sessionId: null, allowedSubmissionMode: null, firstSolverClosed: false, createdAt: deadline });

        store.submissions.set("sub-r-won-int", {
            id: "sub-r-won-int", studentId: "RUNNER_INT", taskId: "t-won-int", mode: "TEXT",
            fileUrl: null, externalLink: null, textContent: "runner answer",
            lastSavedAt: new Date("2026-01-01T10:00:00Z"), createdAt: new Date("2026-01-01T10:00:00Z"),
            gradedAt: afterDeadline, understandingScore: 2, approachScore: 3, correctnessScore: 3, implementationScore: 2,
        });
        store.submissions.set("sub-r-open-int", {
            id: "sub-r-open-int", studentId: "RUNNER_INT", taskId: "t-open-int", mode: "TEXT",
            fileUrl: null, externalLink: null, textContent: "runner open answer",
            lastSavedAt: new Date("2026-01-01T10:00:00Z"), createdAt: new Date("2026-01-01T10:00:00Z"),
            gradedAt: null, understandingScore: null, approachScore: null, correctnessScore: null, implementationScore: null,
        });
        store.submissions.set("sub-r-won-beg", {
            id: "sub-r-won-beg", studentId: "RUNNER_BEG", taskId: "t-won-beg", mode: "TEXT",
            fileUrl: null, externalLink: null, textContent: "runner beg answer",
            lastSavedAt: new Date("2026-01-01T10:00:00Z"), createdAt: new Date("2026-01-01T10:00:00Z"),
            gradedAt: null, understandingScore: null, approachScore: null, correctnessScore: null, implementationScore: null,
        });

        store.stTransactions.set("tx-fs-int", {
            id: "tx-fs-int", studentId: "WINNER_INT", levelId: "lvl-1", weekId: null,
            type: "REWARD", reason: "FIRST_SOLVER", amount: 5, relatedEntityId: "t-won-int",
            idempotencyKey: "FIRST_SOLVER:t-won-int", wasHalvedDueToLateResource: false,
        });
        store.stTransactions.set("tx-fs-beg", {
            id: "tx-fs-beg", studentId: "WINNER_BEG", levelId: null, weekId: "wk-1",
            type: "REWARD", reason: "FIRST_SOLVER", amount: 5, relatedEntityId: "t-won-beg",
            idempotencyKey: "FIRST_SOLVER:t-won-beg", wasHalvedDueToLateResource: false,
        });

        const prisma = createFakePrisma(store);
        await deleteStudent("WINNER_INT", {
            prisma,
            authAdmin: createFakeAuthAdmin([{ id: "u-w1", email: "w1@nst.dev", app_metadata: { role: "student" } }]).client,
            storage: createFakeStorage(new Set()).client,
        });
        await deleteStudent("WINNER_BEG", {
            prisma,
            authAdmin: createFakeAuthAdmin([{ id: "u-w2", email: "w2@nst.dev", app_metadata: { role: "student" } }]).client,
            storage: createFakeStorage(new Set()).client,
        });

        assert.strictEqual(store.stTransactions.size, 0, "Winners' FIRST_SOLVER transactions must be deleted");
        assert.strictEqual(store.tasks.get("t-won-int")!.firstSolverClosed, true);
        assert.strictEqual(store.tasks.get("t-won-beg")!.firstSolverClosed, true);
        assert.strictEqual(store.tasks.get("t-open-int")!.firstSolverClosed, false, "Un-awarded task must remain open");

        // Pure ranker
        const ranked = rankTaskFirstSolverCandidates({
            taskId: "t-won-int",
            taskTitle: "Won Int",
            track: "INTERMEDIATE",
            groupId: "g-int",
            closesAt: deadline,
            now: afterDeadline,
            submissions: [{
                id: "sub-r-won-int", studentId: "RUNNER_INT", taskId: "t-won-int",
                studentName: "Runner Int", studentGroupId: "g-int", mode: "TEXT",
                fileUrl: null, externalLink: null, textContent: "runner answer",
                lastSavedAt: new Date("2026-01-01T10:00:00Z"), createdAt: new Date("2026-01-01T10:00:00Z"),
                gradedAt: afterDeadline, understandingScore: 2, approachScore: 3, correctnessScore: 3, implementationScore: 2,
                taskGrade: null,
            }],
            existingAward: null,
            firstSolverClosed: true,
        });
        assert.strictEqual(ranked.suggestion.status, "NO_CANDIDATE");
        assert.strictEqual(ranked.suggestion.suggestedStudentId, null);
        assert.strictEqual(ranked.rankedCandidates.length, 0);

        // Batch suggestions
        const suggestions = await computeTaskFirstSolverSuggestions(prisma, {
            track: "INTERMEDIATE",
            groupId: "g-int",
            tasks: [
                { id: "t-won-int", title: "Won Int", type: "INTERNAL", closesAt: deadline, firstSolverClosed: true },
                { id: "t-open-int", title: "Open Int", type: "INTERNAL", closesAt: deadline, firstSolverClosed: false },
            ],
            now: afterDeadline,
        });
        assert.strictEqual(suggestions[0].status, "NO_CANDIDATE");
        assert.strictEqual(suggestions[1].status, "CANDIDATE");
        assert.strictEqual(suggestions[1].suggestedStudentId, "RUNNER_INT");

        // Context loader
        const ctx = await getTaskFirstSolverContext(prisma, "t-won-int", afterDeadline);
        assert.strictEqual(ctx.suggestion.status, "NO_CANDIDATE");
        assert.strictEqual(ctx.suggestion.suggestedStudentId, null);

        // confirmTaskFirstSolver
        await assert.rejects(
            () => confirmTaskFirstSolver(
                { taskId: "t-won-int", studentId: "RUNNER_INT", confirmedBy: "inst-1" },
                { prisma, now: () => afterDeadline }
            ),
            /closed and cannot be awarded/
        );

        // gradeSubmission (INTERMEDIATE)
        store.submissions.get("sub-r-won-int")!.gradedAt = null;
        await assert.rejects(
            () => gradeSubmission(
                {
                    submissionId: "sub-r-won-int",
                    gradedBy: "inst-1",
                    understandingScore: 2,
                    approachScore: 3,
                    correctnessScore: 3,
                    implementationScore: 2,
                    isFirstSolver: true,
                },
                { prisma, now: () => afterDeadline }
            ),
            /closed and cannot be awarded/
        );

        // finalizeWeekGrading (BEGINNER)
        await assert.rejects(
            () => finalizeWeekGrading(
                {
                    studentId: "RUNNER_BEG",
                    weekId: "wk-1",
                    gradedBy: "inst-1",
                    firstSolverTaskIds: ["t-won-beg"],
                },
                { prisma, now: () => afterDeadline }
            ),
            /closed and cannot be awarded/
        );

        assert.strictEqual(store.stTransactions.size, 0, "No replacement FIRST_SOLVER award may be created");
        console.log("PASS 8: First Solver closed flag blocks all paths and keeps un-awarded tasks open");
    }

    console.log("\nAll Student Hard Delete tests passed!");
}

runTests().catch((err) => {
    console.error("TEST FAILED:", err);
    process.exit(1);
});
