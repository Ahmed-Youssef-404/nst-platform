// src/lib/actions/auth.ts
"use server";

import { createClient } from "@/lib/supabase/server";
import { redirect } from "next/navigation";
import { PrismaClient } from "@/generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import type { UserRole } from "@/types/types";
import { normalizeEmail } from "@/lib/auth/normalize-email";
import { verifyAccountAccess } from "@/lib/auth/account-access";

const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter });

interface LoginInput {
    email: string;
    password: string;
}

interface LoginResult {
    success: boolean;
    error?: string;
}

export async function loginAction(input: LoginInput): Promise<LoginResult> {
    const { password } = input;
    const email = normalizeEmail(input.email);

    const supabase = await createClient();

    const { data, error } = await supabase.auth.signInWithPassword({
        email,
        password,
    });

    if (error) {
        return {
            success: false,
            error: "Invalid email or password.",
        };
    }

    const access = await verifyAccountAccess(prisma, {
        authUserId: data.user.id,
        email: data.user.email,
        role: data.user.app_metadata?.role,
    });

        if (!access.allowed) {
            await supabase.auth.signOut();

            if (access.reason === "inactive") {
                return {
                    success: false,
                    error: "This account is currently deactivated. Please contact support.",
                };
            }

            if (access.reason === "error") {
                return {
                    success: false,
                    error: "Unable to verify your account right now. Please try again.",
                };
            }

            return {
                success: false,
                error: "This account is not properly configured. Please contact support.",
            };
        }

        // Redirect to the right dashboard based on role
        const destinationByRole: Record<UserRole, string> = {
            super_admin: "/super-admin",
            instructor: "/instructor",
            student: "/student",
        };

        redirect(destinationByRole[access.role]);
    }

    export async function logoutAction() {
        const supabase = await createClient();
        await supabase.auth.signOut();
        return { success: true };
    }