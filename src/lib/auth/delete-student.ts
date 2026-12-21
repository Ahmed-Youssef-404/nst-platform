// src/lib/auth/delete-student.ts
// Permanently hard-deletes a Student across Supabase Storage, Supabase Auth,
// and PostgreSQL (via existing ON DELETE CASCADE foreign keys).
//
// Deletion sequence (fail-fast so the DB row stays intact for retry until the end):
//   1. Validate input and required Supabase environment configuration.
//   2. Load the student record and DB-referenced file URLs.
//   3. Paginate ALL Supabase Auth users to locate the exact student identity
//      by normalized email (never assuming Auth UUID === Student.id).
//   4. Discover all Storage objects exclusively owned by this student (both
//      DB-referenced and orphaned/legacy objects across all historical folders),
//      verifying no other student references any candidate object.
//   5. Delete Storage objects in batches. Abort on any error.
//   6. Permanently delete the Supabase Auth user (if found). Abort on any error.
//   7. In a single Prisma transaction (locking tasks before students):
//      - Mark Task.firstSolverClosed = true ONLY for tasks where this student
//        actually received a FIRST_SOLVER STTransaction.
//      - Delete the Student row (cascading all related DB records).

import { createClient, type User } from "@supabase/supabase-js";
import { PrismaClient } from "@/generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { normalizeEmail } from "@/lib/auth/normalize-email";
import { extractSubmissionStoragePath } from "@/lib/submissions/upload-file";
import { lockRowsForUpdate } from "@/lib/submissions/first-solver";

const BUCKET_NAME = "submissions";
const STORAGE_LIST_PAGE_SIZE = 1000;
const STORAGE_REMOVE_BATCH_SIZE = 100;
const AUTH_LIST_PAGE_SIZE = 1000;
const DB_IN_BATCH_SIZE = 500;

export interface StorageListEntry {
    name: string;
    id: string | null;
}

export interface StorageBucketClient {
    list: (
        path?: string,
        options?: { limit?: number; offset?: number }
    ) => Promise<{
        data: StorageListEntry[] | null;
        error: { message: string } | null;
    }>;
    remove: (paths: string[]) => Promise<{
        data: unknown;
        error: { message: string } | null;
    }>;
}

export interface AuthAdminClient {
    listUsers: (params?: { page?: number; perPage?: number }) => Promise<{
        data: {
            users: Array<Pick<User, "id" | "email" | "app_metadata">>;
            nextPage?: number | null;
            lastPage?: number;
        };
        error: { message: string } | null;
    }>;
    deleteUser: (
        id: string,
        shouldSoftDelete?: boolean
    ) => Promise<{
        data: unknown;
        error: { message: string } | null;
    }>;
}

export interface DeleteStudentDependencies {
    prisma?: PrismaClient;
    authAdmin?: AuthAdminClient;
    storage?: StorageBucketClient;
}

export interface DeleteStudentResult {
    studentId: string;
    email: string;
    deletedStoragePaths: string[];
    deletedAuthUserId: string | null;
    closedFirstSolverTaskIds: string[];
    warnings: string[];
}

function createDefaultClients() {
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

    if (!supabaseUrl || !serviceRoleKey) {
        throw new Error(
            "Server is missing required Supabase configuration (NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY)."
        );
    }

    const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey, {
        auth: {
            autoRefreshToken: false,
            persistSession: false,
        },
    });

    const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });
    const prisma = new PrismaClient({ adapter });

    return {
        prisma,
        authAdmin: supabaseAdmin.auth.admin as unknown as AuthAdminClient,
        storage: supabaseAdmin.storage.from(BUCKET_NAME) as unknown as StorageBucketClient,
    };
}

/**
 * Extracts a Supabase Storage object path inside the `"submissions"` bucket
 * for a week resource (`week-resources/{weekId}/{studentId}/...`).
 */
export function extractWeekResourceStoragePath(
    fileUrl: string | null | undefined
): string | null {
    const trimmed = fileUrl?.trim();
    if (!trimmed) {
        return null;
    }

    let candidate = trimmed;

    if (/^https?:\/\//i.test(trimmed)) {
        try {
            const parsed = new URL(trimmed);
            const match =
                /\/storage\/v1\/object\/(?:public|sign|authenticated)\/([^/]+)\/(.+)$/.exec(
                    parsed.pathname
                );
            if (!match || match[1] !== BUCKET_NAME) {
                return null;
            }
            candidate = decodeURIComponent(match[2]);
        } catch {
            return null;
        }
    }

    candidate = candidate.replace(/^\/+/, "");
    if (candidate.startsWith(`${BUCKET_NAME}/`)) {
        candidate = candidate.slice(BUCKET_NAME.length + 1);
    }

    if (
        !candidate ||
        !candidate.startsWith("week-resources/") ||
        candidate.includes("..")
    ) {
        return null;
    }

    return candidate;
}

/**
 * Strictly checks whether a Storage object path lies inside the exact folder
 * segment belonging to `studentId` (never substring matching, so "NST10" never
 * matches "NST100"):
 *   - Task submissions:  {taskId}/{studentId}/...
 *   - Week resources:    week-resources/{weekId}/{studentId}/...
 */
export function isPathOwnedByStudent(path: string, studentId: string): boolean {
    const normalized = path.replace(/^\/+/, "");
    if (!normalized || normalized.includes("..")) {
        return false;
    }

    const parts = normalized.split("/");
    if (parts[0] === "week-resources") {
        return (
            parts.length >= 4 &&
            parts[1].length > 0 &&
            parts[2] === studentId &&
            parts.slice(3).every((p) => p.length > 0)
        );
    }

    return (
        parts.length >= 3 &&
        parts[0].length > 0 &&
        parts[1] === studentId &&
        parts.slice(2).every((p) => p.length > 0)
    );
}

function getOwnerFolderPrefix(path: string): string | null {
    const parts = path.replace(/^\/+/, "").split("/");
    if (parts[0] === "week-resources" && parts.length >= 4) {
        return `week-resources/${parts[1]}/${parts[2]}`;
    }
    if (parts[0] !== "week-resources" && parts.length >= 3) {
        return `${parts[0]}/${parts[1]}`;
    }
    return null;
}

async function listAllEntries(
    storage: StorageBucketClient,
    prefix: string
): Promise<StorageListEntry[]> {
    const entries: StorageListEntry[] = [];
    let offset = 0;

    while (true) {
        const { data, error } = await storage.list(prefix, {
            limit: STORAGE_LIST_PAGE_SIZE,
            offset,
        });

        if (error) {
            throw new Error(
                `Failed to list Storage folder "${prefix || "/"}": ${error.message}`
            );
        }

        const page = data ?? [];
        if (page.length === 0) {
            break;
        }

        entries.push(...page);
        if (page.length < STORAGE_LIST_PAGE_SIZE) {
            break;
        }

        offset += page.length;
    }

    return entries;
}

async function listFilesRecursively(
    storage: StorageBucketClient,
    folderPrefix: string,
    studentId: string,
    outFiles: Set<string>,
    visitedFolders: Set<string>
): Promise<void> {
    if (visitedFolders.has(folderPrefix)) {
        return;
    }
    visitedFolders.add(folderPrefix);

    const entries = await listAllEntries(storage, folderPrefix);
    for (const entry of entries) {
        if (!entry.name) continue;
        const fullPath = `${folderPrefix}/${entry.name}`;
        if (entry.id === null) {
            await listFilesRecursively(
                storage,
                fullPath,
                studentId,
                outFiles,
                visitedFolders
            );
        } else if (isPathOwnedByStudent(fullPath, studentId)) {
            outFiles.add(fullPath);
        }
    }
}

async function discoverStudentStoragePaths(params: {
    prisma: PrismaClient;
    storage: StorageBucketClient;
    studentId: string;
    dbSubmissionFileUrls: Array<string | null>;
    dbWeekResourceFileUrls: Array<string | null>;
    warnings: string[];
}): Promise<string[]> {
    const {
        prisma,
        storage,
        studentId,
        dbSubmissionFileUrls,
        dbWeekResourceFileUrls,
        warnings,
    } = params;

    const candidatePaths = new Set<string>();
    const rawValuesByPath = new Map<string, Set<string>>();
    const extraFolderPrefixes = new Set<string>();

    const recordDbUrl = (rawUrl: string | null, normalizedPath: string | null) => {
        if (!rawUrl || !rawUrl.trim()) return;
        if (!normalizedPath) {
            return;
        }
        if (!isPathOwnedByStudent(normalizedPath, studentId)) {
            warnings.push(
                `Skipped Storage path not exclusively owned by student "${studentId}": "${normalizedPath}".`
            );
            return;
        }

        candidatePaths.add(normalizedPath);
        const rawSet = rawValuesByPath.get(normalizedPath) ?? new Set<string>();
        rawSet.add(rawUrl.trim());
        rawSet.add(normalizedPath);
        rawValuesByPath.set(normalizedPath, rawSet);

        const folderPrefix = getOwnerFolderPrefix(normalizedPath);
        if (folderPrefix) {
            extraFolderPrefixes.add(folderPrefix);
        }
    };

    for (const url of dbSubmissionFileUrls) {
        recordDbUrl(url, extractSubmissionStoragePath(url));
    }

    for (const url of dbWeekResourceFileUrls) {
        recordDbUrl(url, extractWeekResourceStoragePath(url));
    }

    // Scan ALL historical top-level folders in the "submissions" bucket
    // (never restricted to the student's current groupId).
    const visitedStudentFolders = new Set<string>();
    const rootEntries = await listAllEntries(storage, "");

    for (const rootEntry of rootEntries) {
        if (!rootEntry.name || rootEntry.id !== null) {
            continue;
        }

        if (rootEntry.name === "week-resources") {
            const weekEntries = await listAllEntries(storage, "week-resources");
            for (const weekEntry of weekEntries) {
                if (!weekEntry.name || weekEntry.id !== null) {
                    continue;
                }
                const weekPrefix = `week-resources/${weekEntry.name}`;
                const studentFolders = await listAllEntries(storage, weekPrefix);
                for (const folder of studentFolders) {
                    if (folder.id === null && folder.name === studentId) {
                        await listFilesRecursively(
                            storage,
                            `${weekPrefix}/${studentId}`,
                            studentId,
                            candidatePaths,
                            visitedStudentFolders
                        );
                    }
                }
            }
        } else {
            const taskPrefix = rootEntry.name;
            const studentFolders = await listAllEntries(storage, taskPrefix);
            for (const folder of studentFolders) {
                if (folder.id === null && folder.name === studentId) {
                    await listFilesRecursively(
                        storage,
                        `${taskPrefix}/${studentId}`,
                        studentId,
                        candidatePaths,
                        visitedStudentFolders
                    );
                }
            }
        }
    }

    // Also inspect any folders referenced directly by DB URLs that were not
    // yet visited during bucket discovery.
    for (const prefix of extraFolderPrefixes) {
        if (!visitedStudentFolders.has(prefix)) {
            await listFilesRecursively(
                storage,
                prefix,
                studentId,
                candidatePaths,
                visitedStudentFolders
            );
        }
    }

    if (candidatePaths.size === 0) {
        return [];
    }

    // Verify no other student's DB record references any candidate path.
    const refCheckValues = new Set<string>();
    for (const path of candidatePaths) {
        refCheckValues.add(path);
        const rawSet = rawValuesByPath.get(path);
        if (rawSet) {
            for (const v of rawSet) refCheckValues.add(v);
        }
    }

    const sharedPaths = new Set<string>();
    const allCheckValues = Array.from(refCheckValues);

    for (let i = 0; i < allCheckValues.length; i += DB_IN_BATCH_SIZE) {
        const batch = allCheckValues.slice(i, i + DB_IN_BATCH_SIZE);
        const [otherSubmissions, otherResources] = await Promise.all([
            prisma.submission.findMany({
                where: {
                    studentId: { not: studentId },
                    fileUrl: { in: batch },
                },
                select: { fileUrl: true },
            }),
            prisma.weekResourceSubmission.findMany({
                where: {
                    studentId: { not: studentId },
                    fileUrl: { in: batch },
                },
                select: { fileUrl: true },
            }),
        ]);

        for (const row of otherSubmissions) {
            const p = extractSubmissionStoragePath(row.fileUrl);
            if (p) sharedPaths.add(p);
        }
        for (const row of otherResources) {
            const p = extractWeekResourceStoragePath(row.fileUrl);
            if (p) sharedPaths.add(p);
        }
    }

    const safePaths: string[] = [];
    for (const path of candidatePaths) {
        if (sharedPaths.has(path)) {
            warnings.push(
                `Preserved shared Storage file referenced by another student: "${path}".`
            );
            continue;
        }
        safePaths.push(path);
    }

    return safePaths.sort();
}

async function resolveStudentAuthUser(
    authAdmin: AuthAdminClient,
    normalizedStudentEmail: string
): Promise<Pick<User, "id" | "email" | "app_metadata"> | null> {
    const matches: Array<Pick<User, "id" | "email" | "app_metadata">> = [];
    let page = 1;

    while (true) {
        const { data, error } = await authAdmin.listUsers({
            page,
            perPage: AUTH_LIST_PAGE_SIZE,
        });

        if (error) {
            throw new Error(
                `Failed to search Supabase Auth users: ${error.message}`
            );
        }

        const users = data?.users ?? [];
        for (const user of users) {
            if (normalizeEmail(user.email ?? "") === normalizedStudentEmail) {
                matches.push(user);
            }
        }

        const nextPage = data?.nextPage ?? null;
        const lastPage =
            typeof data?.lastPage === "number" ? data.lastPage : null;

        if (users.length === 0) {
            break;
        }

        if (nextPage === null) {
            break;
        }

        if (lastPage !== null && lastPage > 0 && page >= lastPage) {
            break;
        }

        if (nextPage <= page) {
            break;
        }

        page = nextPage;
    }

    if (matches.length === 0) {
        return null;
    }

    if (matches.length > 1) {
        throw new Error(
            `Cannot safely delete student: multiple Supabase Auth accounts (${matches.length}) match "${normalizedStudentEmail}".`
        );
    }

    const matched = matches[0];
    const role = matched.app_metadata?.role;
    if (role !== "student") {
        throw new Error(
            `Cannot safely delete student: matching Supabase Auth account for "${normalizedStudentEmail}" has role "${String(role ?? "unknown")}", not "student".`
        );
    }

    return matched;
}

export async function deleteStudent(
    rawStudentId: string,
    deps?: DeleteStudentDependencies
): Promise<DeleteStudentResult> {
    // 1. Validate studentId before touching any external system.
    if (
        typeof rawStudentId !== "string" ||
        !rawStudentId.trim() ||
        rawStudentId !== rawStudentId.trim() ||
        rawStudentId.includes("/") ||
        rawStudentId.includes("\\") ||
        rawStudentId.includes("..")
    ) {
        throw new Error("Invalid student ID.");
    }
    const studentId = rawStudentId;

    // Require Supabase env vars when using default clients.
    const needsDefaultClients =
        !deps?.prisma || !deps?.authAdmin || !deps?.storage;
    const defaults = needsDefaultClients ? createDefaultClients() : null;

    const prisma = deps?.prisma ?? defaults!.prisma;
    const authAdmin = deps?.authAdmin ?? defaults!.authAdmin;
    const storage = deps?.storage ?? defaults!.storage;

    const warnings: string[] = [];

    // 2. Load the student and all DB-referenced file URLs.
    const student = await prisma.student.findUnique({
        where: { id: studentId },
        select: {
            id: true,
            email: true,
            groupId: true,
            submissions: {
                select: { fileUrl: true },
            },
            weekResourceSubmissions: {
                select: { fileUrl: true },
            },
        },
    });

    if (!student) {
        throw new Error(`Student "${studentId}" not found.`);
    }

    const email = normalizeEmail(student.email);
    if (!email) {
        throw new Error(
            `Student "${studentId}" does not have a valid email address.`
        );
    }

    // 3. Resolve exact Supabase Auth account (all pages, ambiguity & role checks).
    const authUser = await resolveStudentAuthUser(authAdmin, email);

    // 4. Discover & verify all Storage files exclusively owned by this student.
    const storagePaths = await discoverStudentStoragePaths({
        prisma,
        storage,
        studentId,
        dbSubmissionFileUrls: student.submissions.map((s) => s.fileUrl),
        dbWeekResourceFileUrls: student.weekResourceSubmissions.map(
            (r) => r.fileUrl
        ),
        warnings,
    });

    // 5. Delete Storage objects in batches. Abort before Auth/DB on any error.
    for (let i = 0; i < storagePaths.length; i += STORAGE_REMOVE_BATCH_SIZE) {
        const batch = storagePaths.slice(i, i + STORAGE_REMOVE_BATCH_SIZE);
        const { error } = await storage.remove(batch);
        if (error) {
            throw new Error(
                `Failed to delete student Storage files: ${error.message}. Auth account and database record were preserved for retry.`
            );
        }
    }

    // 6. Permanently delete Supabase Auth account (if present). Abort before DB on error.
    let deletedAuthUserId: string | null = null;
    if (authUser) {
        const { error } = await authAdmin.deleteUser(authUser.id, false);
        if (error) {
            throw new Error(
                `Failed to delete Supabase Auth account: ${error.message}. Database record was preserved for retry.`
            );
        }
        deletedAuthUserId = authUser.id;
    } else {
        warnings.push(
            `No matching Supabase Auth account was found for "${email}". Database and Storage cleanup proceeded.`
        );
    }

    // 7. Delete the Student row inside a transaction:
    //    - Close Task.firstSolverClosed = true ONLY for tasks where this student
    //      actually holds a FIRST_SOLVER STTransaction.
    //    - Lock "tasks" before "students" to match the global deadlock-prevention order.
    //    - Delete the student (cascading all related records including STTransactions).
    const MAX_TX_ATTEMPTS = 2;
    let closedFirstSolverTaskIds: string[] = [];

    for (let attempt = 1; attempt <= MAX_TX_ATTEMPTS; attempt++) {
        try {
            closedFirstSolverTaskIds = await prisma.$transaction(async (tx) => {
                const preAwards = await tx.sTTransaction.findMany({
                    where: {
                        studentId,
                        reason: "FIRST_SOLVER",
                        relatedEntityId: { not: null },
                    },
                    select: { relatedEntityId: true },
                });

                const taskIdsToLock = Array.from(
                    new Set(
                        preAwards
                            .map((a) => a.relatedEntityId)
                            .filter((id): id is string => Boolean(id))
                    )
                ).sort();

                if (taskIdsToLock.length > 0) {
                    await lockRowsForUpdate(tx, "tasks", taskIdsToLock);
                }
                await lockRowsForUpdate(tx, "students", [studentId]);

                const txStudent = await tx.student.findUnique({
                    where: { id: studentId },
                    select: { id: true },
                });
                if (!txStudent) {
                    throw new Error(`Student "${studentId}" not found.`);
                }

                // Re-read after locking the student to catch any award committed
                // between the initial read and lock acquisition.
                const lockedAwards = await tx.sTTransaction.findMany({
                    where: {
                        studentId,
                        reason: "FIRST_SOLVER",
                        relatedEntityId: { not: null },
                    },
                    select: { relatedEntityId: true },
                });

                const finalTaskIds = Array.from(
                    new Set(
                        lockedAwards
                            .map((a) => a.relatedEntityId)
                            .filter((id): id is string => Boolean(id))
                    )
                ).sort();

                const lockedSet = new Set(taskIdsToLock);
                if (finalTaskIds.some((id) => !lockedSet.has(id))) {
                    const retryErr = new Error(
                        "FIRST_SOLVER_LOCK_RETRY"
                    ) as Error & { code?: string };
                    retryErr.code = "FIRST_SOLVER_LOCK_RETRY";
                    throw retryErr;
                }

                if (finalTaskIds.length > 0) {
                    await tx.task.updateMany({
                        where: { id: { in: finalTaskIds } },
                        data: { firstSolverClosed: true },
                    });
                }

                await tx.student.delete({
                    where: { id: studentId },
                });

                return finalTaskIds;
            });
            break;
        } catch (error) {
            const isRetryable =
                error instanceof Error &&
                (error as Error & { code?: string }).code ===
                    "FIRST_SOLVER_LOCK_RETRY";
            if (isRetryable && attempt < MAX_TX_ATTEMPTS) {
                continue;
            }
            if (error instanceof Error && error.message === `Student "${studentId}" not found.`) {
                throw error;
            }
            throw new Error(
                `Failed to delete student database record: ${error instanceof Error ? error.message : String(error)}.`
            );
        }
    }

    return {
        studentId,
        email,
        deletedStoragePaths: storagePaths,
        deletedAuthUserId,
        closedFirstSolverTaskIds,
        warnings,
    };
}

