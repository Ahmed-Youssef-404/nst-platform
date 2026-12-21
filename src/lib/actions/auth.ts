// src/lib/actions/auth.ts
"use server";

import { createClient } from "@/lib/supabase/server";
import { redirect } from "next/navigation";
import { PrismaClient } from "@/generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { normalizeEmail } from "@/lib/auth/normalize-email";
import { verifyLoginAndResolveDestination } from "@/lib/auth/account-access";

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

    if (error || !data?.user) {
        return {
            success: false,
            error: "Invalid email or password.",
        };
    }

    const result = await verifyLoginAndResolveDestination({
        db: prisma,
        authUser: data.user,
        signOut: () => supabase.auth.signOut(),
    });

    if (!result.allowed) {
        return {
            success: false,
            error: result.error,
        };
    }

    redirect(result.destination);
}

export async function logoutAction() {
    const supabase = await createClient();
    await supabase.auth.signOut();
    return { success: true };
}