// src/lib/auth/__tests__/account-access.test.ts
// Test suite for centralized database-backed account lifecycle access checks.
// Run with: npx tsx src/lib/auth/__tests__/account-access.test.ts

import assert from "node:assert";
import type { AccountStatus } from "@/generated/prisma/client";
import {
    isValidUserRole,
    verifyAccountAccess,
    verifyLoginAndResolveDestination,
    type AccountAccessDb,
} from "@/lib/auth/account-access";

interface MockStudentRow {
    id: string;
    email: string;
    status: AccountStatus;
}

interface MockInstructorRow {
    id: string;
    status: AccountStatus;
}

interface MockSuperAdminRow {
    id: string;
}

function createMockDb(seed?: {
    students?: MockStudentRow[];
    instructors?: MockInstructorRow[];
    superAdmins?: MockSuperAdminRow[];
    shouldThrow?: boolean;
}): AccountAccessDb {
    const students = seed?.students ?? [];
    const instructors = seed?.instructors ?? [];
    const superAdmins = seed?.superAdmins ?? [];
    const shouldThrow = seed?.shouldThrow ?? false;

    const maybeThrow = () => {
        if (shouldThrow) {
            throw new Error("Simulated database connection failure");
        }
    };

    return {
        student: {
            findMany: async ({ where, take }) => {
                maybeThrow();
                const target = where.email.equals.toLowerCase();
                return students
                    .filter((s) => s.email.toLowerCase() === target)
                    .slice(0, take)
                    .map((s) => ({ id: s.id, status: s.status }));
            },
        },
        instructor: {
            findUnique: async ({ where }) => {
                maybeThrow();
                const row = instructors.find((i) => i.id === where.id);
                return row ? { id: row.id, status: row.status } : null;
            },
        },
        superAdmin: {
            findUnique: async ({ where }) => {
                maybeThrow();
                const row = superAdmins.find((a) => a.id === where.id);
                return row ? { id: row.id } : null;
            },
        },
    };
}

async function runTests() {
    console.log("Running Account Access Hardening Test Suite...\n");

    // -----------------------------------------------------------------------
    // Role validation
    // -----------------------------------------------------------------------
    assert.strictEqual(isValidUserRole("student"), true);
    assert.strictEqual(isValidUserRole("instructor"), true);
    assert.strictEqual(isValidUserRole("super_admin"), true);
    assert.strictEqual(isValidUserRole("admin"), false);
    assert.strictEqual(isValidUserRole(undefined), false);
    assert.strictEqual(isValidUserRole(null), false);
    console.log("PASS 1: Role validation accepts only known roles");

    // -----------------------------------------------------------------------
    // Student scenarios
    // -----------------------------------------------------------------------
    const studentDb = createMockDb({
        students: [
            { id: "NST1001", email: "active@nst.dev", status: "ACTIVE" },
            { id: "NST1002", email: "soft@nst.dev", status: "SOFT_DELETED" },
            { id: "NST1003", email: "deleting@nst.dev", status: "DELETING" },
            { id: "NST1004", email: "Legacy@NST.dev", status: "ACTIVE" },
            { id: "NST1005", email: "Dup@nst.dev", status: "ACTIVE" },
            { id: "NST1006", email: "dup@NST.dev", status: "ACTIVE" },
            { id: "NST1007", email: "LegacyDeleted@NST.dev", status: "SOFT_DELETED" },
            { id: "NST1008", email: "exact@nst.dev", status: "ACTIVE" },
            { id: "NST1009", email: "Exact@NST.dev", status: "ACTIVE" },
        ],
    });

    const activeStudent = await verifyAccountAccess(studentDb, {
        authUserId: "auth-uuid-1",
        email: "active@nst.dev",
        role: "student",
    });
    assert.deepStrictEqual(activeStudent, {
        allowed: true,
        role: "student",
        dbId: "NST1001",
        status: "ACTIVE",
    });

    const softDeletedStudent = await verifyAccountAccess(studentDb, {
        authUserId: "auth-uuid-2",
        email: "soft@nst.dev",
        role: "student",
    });
    assert.deepStrictEqual(softDeletedStudent, {
        allowed: false,
        reason: "inactive",
    });

    const deletingStudent = await verifyAccountAccess(studentDb, {
        authUserId: "auth-uuid-3",
        email: "deleting@nst.dev",
        role: "student",
    });
    assert.deepStrictEqual(deletingStudent, {
        allowed: false,
        reason: "inactive",
    });

    const missingStudent = await verifyAccountAccess(studentDb, {
        authUserId: "auth-uuid-missing",
        email: "missing@nst.dev",
        role: "student",
    });
    assert.deepStrictEqual(missingStudent, {
        allowed: false,
        reason: "missing",
    });

    // Legacy mixed-case email fallback still resolves ACTIVE student code
    const legacyActiveStudent = await verifyAccountAccess(studentDb, {
        authUserId: "auth-uuid-4",
        email: "  LEGACY@nst.dev ",
        role: "student",
    });
    assert.deepStrictEqual(legacyActiveStudent, {
        allowed: true,
        role: "student",
        dbId: "NST1004",
        status: "ACTIVE",
    });

    // Legacy mixed-case email fallback still denies SOFT_DELETED student
    const legacyDeletedStudent = await verifyAccountAccess(studentDb, {
        authUserId: "auth-uuid-7",
        email: "legacydeleted@nst.dev",
        role: "student",
    });
    assert.deepStrictEqual(legacyDeletedStudent, {
        allowed: false,
        reason: "inactive",
    });

    // Ambiguous legacy casing fails closed
    const ambiguousStudent = await verifyAccountAccess(studentDb, {
        authUserId: "auth-uuid-5",
        email: "dup@nst.dev",
        role: "student",
    });
    assert.deepStrictEqual(ambiguousStudent, {
        allowed: false,
        reason: "ambiguous",
    });

    // Regression: exact normalized match MUST still fail as ambiguous when
    // another student record matches the same email with different casing.
    const exactPlusMixedCaseStudent = await verifyAccountAccess(studentDb, {
        authUserId: "auth-uuid-8",
        email: "exact@nst.dev",
        role: "student",
    });
    assert.deepStrictEqual(exactPlusMixedCaseStudent, {
        allowed: false,
        reason: "ambiguous",
    });

    console.log("PASS 2: Student ACTIVE/SOFT_DELETED/DELETING/missing/legacy/ambiguous");

    // -----------------------------------------------------------------------
    // Instructor scenarios
    // -----------------------------------------------------------------------
    const instructorDb = createMockDb({
        instructors: [
            { id: "inst-active", status: "ACTIVE" },
            { id: "inst-soft", status: "SOFT_DELETED" },
            { id: "inst-deleting", status: "DELETING" },
        ],
    });

    assert.deepStrictEqual(
        await verifyAccountAccess(instructorDb, {
            authUserId: "inst-active",
            email: "inst@nst.dev",
            role: "instructor",
        }),
        { allowed: true, role: "instructor", dbId: "inst-active", status: "ACTIVE" }
    );

    assert.deepStrictEqual(
        await verifyAccountAccess(instructorDb, {
            authUserId: "inst-active",
            email: null,
            role: "instructor",
        }),
        { allowed: true, role: "instructor", dbId: "inst-active", status: "ACTIVE" }
    );

    assert.deepStrictEqual(
        await verifyAccountAccess(instructorDb, {
            authUserId: "inst-soft",
            email: "inst@nst.dev",
            role: "instructor",
        }),
        { allowed: false, reason: "inactive" }
    );

    assert.deepStrictEqual(
        await verifyAccountAccess(instructorDb, {
            authUserId: "inst-deleting",
            email: "inst@nst.dev",
            role: "instructor",
        }),
        { allowed: false, reason: "inactive" }
    );

    assert.deepStrictEqual(
        await verifyAccountAccess(instructorDb, {
            authUserId: "inst-missing",
            email: "inst@nst.dev",
            role: "instructor",
        }),
        { allowed: false, reason: "missing" }
    );

    console.log("PASS 3: Instructor ACTIVE/SOFT_DELETED/DELETING/missing");

    // -----------------------------------------------------------------------
    // Super Admin scenarios
    // -----------------------------------------------------------------------
    const superAdminDb = createMockDb({
        superAdmins: [{ id: "sa-1" }],
    });

    assert.deepStrictEqual(
        await verifyAccountAccess(superAdminDb, {
            authUserId: "sa-1",
            email: "admin@nst.dev",
            role: "super_admin",
        }),
        { allowed: true, role: "super_admin", dbId: "sa-1" }
    );

    assert.deepStrictEqual(
        await verifyAccountAccess(superAdminDb, {
            authUserId: "sa-1",
            email: null,
            role: "super_admin",
        }),
        { allowed: true, role: "super_admin", dbId: "sa-1" }
    );

    assert.deepStrictEqual(
        await verifyAccountAccess(superAdminDb, {
            authUserId: "sa-missing",
            email: "admin@nst.dev",
            role: "super_admin",
        }),
        { allowed: false, reason: "missing" }
    );

    console.log("PASS 4: Super Admin valid and missing");

    // -----------------------------------------------------------------------
    // Invalid role, missing email, and DB error fail closed
    // -----------------------------------------------------------------------
    assert.deepStrictEqual(
        await verifyAccountAccess(studentDb, {
            authUserId: "auth-uuid-1",
            email: "active@nst.dev",
            role: "unknown_role",
        }),
        { allowed: false, reason: "invalid_role" }
    );

    assert.deepStrictEqual(
        await verifyAccountAccess(studentDb, {
            authUserId: "auth-uuid-1",
            email: null,
            role: "student",
        }),
        { allowed: false, reason: "missing_email" }
    );

    assert.deepStrictEqual(
        await verifyAccountAccess(studentDb, {
            authUserId: "auth-uuid-1",
            email: "   ",
            role: "student",
        }),
        { allowed: false, reason: "missing_email" }
    );

    const brokenDb = createMockDb({ shouldThrow: true });
    assert.deepStrictEqual(
        await verifyAccountAccess(brokenDb, {
            authUserId: "auth-uuid-1",
            email: "active@nst.dev",
            role: "student",
        }),
        { allowed: false, reason: "error" }
    );

    console.log("PASS 5: Invalid role, missing email, and DB error fail closed");

    // -----------------------------------------------------------------------
    // Cross-role isolation: Auth UUID matching an instructor cannot pass as student
    // -----------------------------------------------------------------------
    const mixedDb = createMockDb({
        instructors: [{ id: "inst-active", status: "ACTIVE" }],
    });
    assert.deepStrictEqual(
        await verifyAccountAccess(mixedDb, {
            authUserId: "inst-active",
            email: "inst@nst.dev",
            role: "student",
        }),
        { allowed: false, reason: "missing" }
    );
    console.log("PASS 6: Cross-role isolation & Student Code / Auth UUID separation");

    // -----------------------------------------------------------------------
    // Login verification flow & session revocation on rejection
    // -----------------------------------------------------------------------
    const loginDb = createMockDb({
        students: [
            { id: "NST2001", email: "s-active@nst.dev", status: "ACTIVE" },
            { id: "NST2002", email: "s-soft@nst.dev", status: "SOFT_DELETED" },
            { id: "NST2003", email: "s-deleting@nst.dev", status: "DELETING" },
            { id: "NST2004", email: "s-ambig@nst.dev", status: "ACTIVE" },
            { id: "NST2005", email: "S-AMBIG@nst.dev", status: "ACTIVE" },
        ],
        instructors: [
            { id: "i-active", status: "ACTIVE" },
            { id: "i-soft", status: "SOFT_DELETED" },
        ],
        superAdmins: [{ id: "sa-active" }],
    });

    const expectLoginAllowed = async (
        authUser: { id: string; email: string | null; app_metadata: { role: string } },
        expectedDestination: string
    ) => {
        let signOutCalls = 0;
        const result = await verifyLoginAndResolveDestination({
            db: loginDb,
            authUser,
            signOut: async () => {
                signOutCalls += 1;
            },
        });
        assert.strictEqual(result.allowed, true);
        if (result.allowed) {
            assert.strictEqual(result.destination, expectedDestination);
        }
        assert.strictEqual(signOutCalls, 0, "signOut must not run on allowed login");
    };

    const expectLoginRejected = async (
        db: AccountAccessDb,
        authUser: { id: string; email: string | null; app_metadata: { role: string } } | null,
        expectedReason: string,
        signOutShouldThrow = false
    ) => {
        let signOutCalls = 0;
        const result = await verifyLoginAndResolveDestination({
            db,
            authUser,
            signOut: async () => {
                signOutCalls += 1;
                if (signOutShouldThrow) {
                    throw new Error("Simulated signOut failure");
                }
            },
        });
        assert.strictEqual(result.allowed, false);
        if (!result.allowed) {
            assert.strictEqual(result.reason, expectedReason);
        }
        assert.strictEqual(signOutCalls, 1, "signOut must be called on rejected login");
    };

    // Allowed logins
    await expectLoginAllowed(
        { id: "auth-s1", email: "s-active@nst.dev", app_metadata: { role: "student" } },
        "/student"
    );
    await expectLoginAllowed(
        { id: "i-active", email: "i@nst.dev", app_metadata: { role: "instructor" } },
        "/instructor"
    );
    await expectLoginAllowed(
        { id: "sa-active", email: null, app_metadata: { role: "super_admin" } },
        "/super-admin"
    );

    // Rejected logins (all must invoke signOut)
    await expectLoginRejected(
        loginDb,
        { id: "auth-s2", email: "s-soft@nst.dev", app_metadata: { role: "student" } },
        "inactive"
    );
    await expectLoginRejected(
        loginDb,
        { id: "auth-s3", email: "s-deleting@nst.dev", app_metadata: { role: "student" } },
        "inactive"
    );
    await expectLoginRejected(
        loginDb,
        { id: "i-soft", email: "i-soft@nst.dev", app_metadata: { role: "instructor" } },
        "inactive"
    );
    await expectLoginRejected(
        loginDb,
        { id: "auth-missing", email: "missing@nst.dev", app_metadata: { role: "student" } },
        "missing"
    );
    await expectLoginRejected(
        loginDb,
        { id: "i-missing", email: "i-missing@nst.dev", app_metadata: { role: "instructor" } },
        "missing"
    );
    await expectLoginRejected(
        loginDb,
        { id: "auth-ambig", email: "s-ambig@nst.dev", app_metadata: { role: "student" } },
        "ambiguous"
    );
    await expectLoginRejected(loginDb, null, "missing");
    await expectLoginRejected(
        loginDb,
        { id: "auth-s2", email: "s-soft@nst.dev", app_metadata: { role: "student" } },
        "inactive",
        true
    );

    console.log("PASS 7: Login verification allows ACTIVE/SuperAdmin and signs out all rejected logins");

    console.log("\nAll account access hardening tests passed.");
}

runTests().catch((error) => {
    console.error("Test failed:", error);
    process.exit(1);
});

