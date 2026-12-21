// src/lib/auth/account-access.ts
// Centralized, database-backed account validation used by getCurrentUser(),
// getCurrentStudentId(), and loginAction().
//
// Security model:
//   - Database status is the authoritative source of truth for Students and
//     Instructors (ACTIVE required; SOFT_DELETED and DELETING are denied).
//   - SuperAdmin has no status column and requires an existing SuperAdmin row.
//   - Missing, ambiguous, invalid-role, or unverifiable (DB error) records
//     always fail closed.
//   - Student ID (login code, e.g. "NST1001") is never confused with the
//     Supabase Auth UUID. Because Student does not have an authUserId column
//     in the current schema, Student resolution uses the normalized email
//     bridge with a single-match case-insensitive fallback for legacy rows.

import type { AccountStatus } from "@/generated/prisma/client";
import type { UserRole } from "@/types/types";
import { normalizeEmail } from "@/lib/auth/normalize-email";

const VALID_ROLES = new Set<UserRole>(["super_admin", "instructor", "student"]);

export function isValidUserRole(value: unknown): value is UserRole {
    return typeof value === "string" && VALID_ROLES.has(value as UserRole);
}

export interface AccountAccessDb {
    student: {
        findMany: (args: {
            where: { email: { equals: string; mode: "insensitive" } };
            select: { id: true; status: true };
            take: number;
        }) => Promise<{ id: string; status: AccountStatus }[]>;
    };
    instructor: {
        findUnique: (args: {
            where: { id: string };
            select: { id: true; status: true };
        }) => Promise<{ id: string; status: AccountStatus } | null>;
    };
    superAdmin: {
        findUnique: (args: {
            where: { id: string };
            select: { id: true };
        }) => Promise<{ id: string } | null>;
    };
}

export type AccountAccessFailureReason =
    | "invalid_role"
    | "missing_email"
    | "missing"
    | "ambiguous"
    | "inactive"
    | "error";

export type AccountAccessResult =
    | {
          allowed: true;
          role: "student";
          dbId: string; // Student login code (students.id), NOT Auth UUID
          status: "ACTIVE";
      }
    | {
          allowed: true;
          role: "instructor";
          dbId: string; // Instructor UUID (instructors.id === Auth UUID)
          status: "ACTIVE";
      }
    | {
          allowed: true;
          role: "super_admin";
          dbId: string; // SuperAdmin UUID (super_admins.id === Auth UUID)
      }
    | {
          allowed: false;
          reason: AccountAccessFailureReason;
      };

async function resolveStudentRecordByEmail(
    db: AccountAccessDb,
    normalizedEmail: string
): Promise<
    | { kind: "found"; record: { id: string; status: AccountStatus } }
    | { kind: "missing" }
    | { kind: "ambiguous" }
> {
    // Single case-insensitive lookup (take: 2) ensures any collision between
    // records differing only by letter casing is rejected even when an exact
    // normalized match exists.
    const matches = await db.student.findMany({
        where: { email: { equals: normalizedEmail, mode: "insensitive" } },
        select: { id: true, status: true },
        take: 2,
    });

    if (matches.length === 1) {
        return { kind: "found", record: matches[0] };
    }

    if (matches.length > 1) {
        return { kind: "ambiguous" };
    }

    return { kind: "missing" };
}

export async function verifyAccountAccess(
    db: AccountAccessDb,
    params: {
        authUserId: string;
        email: string | null | undefined;
        role: unknown;
    }
): Promise<AccountAccessResult> {
    if (!isValidUserRole(params.role)) {
        return { allowed: false, reason: "invalid_role" };
    }

    try {
        if (params.role === "student") {
            const email = normalizeEmail(params.email ?? "");
            if (!email) {
                return { allowed: false, reason: "missing_email" };
            }

            const resolved = await resolveStudentRecordByEmail(db, email);

            if (resolved.kind !== "found") {
                return { allowed: false, reason: resolved.kind };
            }

            if (resolved.record.status !== "ACTIVE") {
                return { allowed: false, reason: "inactive" };
            }

            return {
                allowed: true,
                role: "student",
                dbId: resolved.record.id,
                status: "ACTIVE",
            };
        }

        if (params.role === "instructor") {
            const instructor = await db.instructor.findUnique({
                where: { id: params.authUserId },
                select: { id: true, status: true },
            });

            if (!instructor) {
                return { allowed: false, reason: "missing" };
            }

            if (instructor.status !== "ACTIVE") {
                return { allowed: false, reason: "inactive" };
            }

            return {
                allowed: true,
                role: "instructor",
                dbId: instructor.id,
                status: "ACTIVE",
            };
        }

        // super_admin: no AccountStatus column; verify row exists.
        const superAdmin = await db.superAdmin.findUnique({
            where: { id: params.authUserId },
            select: { id: true },
        });

        if (!superAdmin) {
            return { allowed: false, reason: "missing" };
        }

        return {
            allowed: true,
            role: "super_admin",
            dbId: superAdmin.id,
        };
    } catch {
        // Fail closed if the database cannot verify identity or status.
        return { allowed: false, reason: "error" };
    }
}

const DESTINATION_BY_ROLE: Record<UserRole, string> = {
    super_admin: "/super-admin",
    instructor: "/instructor",
    student: "/student",
};

export type LoginVerificationResult =
    | {
          allowed: true;
          role: UserRole;
          dbId: string;
          destination: string;
      }
    | {
          allowed: false;
          reason: AccountAccessFailureReason;
          error: string;
      };

/**
 * Post-Supabase-Auth verification helper shared by loginAction() and tests.
 * Always calls signOut() before returning a rejection so inactive or invalid
 * accounts are never left with a usable authenticated session.
 */
export async function verifyLoginAndResolveDestination(params: {
    db: AccountAccessDb;
    authUser: {
        id: string;
        email?: string | null;
        app_metadata?: Record<string, unknown> | null;
    } | null | undefined;
    signOut: () => Promise<unknown>;
}): Promise<LoginVerificationResult> {
    const safeSignOut = async () => {
        try {
            await params.signOut();
        } catch {
            // Fail closed: still reject login even if signOut throws.
        }
    };

    if (!params.authUser) {
        await safeSignOut();
        return {
            allowed: false,
            reason: "missing",
            error: "This account is not properly configured. Please contact support.",
        };
    }

    const access = await verifyAccountAccess(params.db, {
        authUserId: params.authUser.id,
        email: params.authUser.email,
        role: params.authUser.app_metadata?.role,
    });

    if (!access.allowed) {
        await safeSignOut();

        if (access.reason === "inactive") {
            return {
                allowed: false,
                reason: access.reason,
                error: "This account is currently deactivated. Please contact support.",
            };
        }

        if (access.reason === "error") {
            return {
                allowed: false,
                reason: access.reason,
                error: "Unable to verify your account right now. Please try again.",
            };
        }

        return {
            allowed: false,
            reason: access.reason,
            error: "This account is not properly configured. Please contact support.",
        };
    }

    return {
        allowed: true,
        role: access.role,
        dbId: access.dbId,
        destination: DESTINATION_BY_ROLE[access.role],
    };
}

