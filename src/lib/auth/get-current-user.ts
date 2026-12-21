// src/lib/auth/get-current-user.ts
// Central helper to identify the currently logged-in user and their role
// This will be used by every protected Server Action and page

import { createClient } from "@/lib/supabase/server";
import { UserRole } from "@/types/types";
import { PrismaClient } from "@/generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { normalizeEmail } from "@/lib/auth/normalize-email";
import { verifyAccountAccess } from "@/lib/auth/account-access";

const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter });

export interface CurrentUser {
    id: string;
    email: string;
    role: UserRole;
}

    interface VerifiedSession {
        user: CurrentUser;
        dbId: string;
    }

    async function resolveVerifiedSession(): Promise<VerifiedSession | null> {
        const supabase = await createClient();

        const {
            data: { user },
            error,
        } = await supabase.auth.getUser();

        if (error || !user) {
            return null;
        }

        const email = normalizeEmail(user.email ?? "");

            // Database status is the authoritative source of truth. A valid Supabase
            // JWT is rejected if the corresponding DB row is missing or not ACTIVE
            // (for Students and Instructors). Role-specific email checks live inside
            // verifyAccountAccess().
            const access = await verifyAccountAccess(prisma, {
                authUserId: user.id,
                email,
                role: user.app_metadata?.role,
            });

            if (!access.allowed) {
                return null;
            }

            return {
                user: {
                    id: user.id,
                    email,
                    role: access.role,
                },
                dbId: access.dbId,
            };
        }

        export async function getCurrentUser(): Promise<CurrentUser | null> {
            const session = await resolveVerifiedSession();
            return session ? session.user : null;
        }

        // IMPORTANT: For students, the Supabase Auth user id (a UUID) is NOT the
        // same as the `id` column in the `students` table (which is the student's
        // login code, e.g. "NST-1001" - see create-student.ts). Every server-side
        // query that needs the real students-table id (to read/write ST balances,
        // submissions, attendance, hint unlocks, etc.) must resolve it through
        // this function - bridging via the unique `email` column - rather than
        // assuming CurrentUser.id can be used directly as a Student foreign key.
        //
        // SuperAdmin and Instructor do NOT have this mismatch (their tables use
        // the Supabase Auth id directly), so this helper is student-specific.
        export async function getCurrentStudentId(): Promise<string | null> {
            const session = await resolveVerifiedSession();

                if (!session || session.user.role !== "student") {
                    return null;
                }

                return session.dbId;
            }