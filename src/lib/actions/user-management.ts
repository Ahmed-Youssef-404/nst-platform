// src/lib/actions/user-management.ts
"use server";

import { revalidatePath } from "next/cache";
import { requireRole } from "@/lib/auth/require-role";
import { createInstructor } from "@/lib/auth/create-instructor";
import { createStudent } from "@/lib/auth/create-student";
import {
    deleteStudent,
    type DeleteStudentResult,
} from "@/lib/auth/delete-student";
import type {
    CreateInstructorInput,
    CreateStudentInput,
} from "@/types/types";

export async function createInstructorAction(input: CreateInstructorInput) {
    // Only a SuperAdmin can create Instructor accounts
    await requireRole(["super_admin"]);

    try {
        const instructor = await createInstructor(input);
        return { success: true, data: instructor };
    } catch (error) {
        return {
            success: false,
            error: error instanceof Error ? error.message : "Unknown error occurred",
        };
    }
}

export async function createStudentAction(input: CreateStudentInput) {
    // Only a SuperAdmin can create Student accounts
    await requireRole(["super_admin"]);

    try {
        const student = await createStudent(input);
        return { success: true, data: student };
    } catch (error) {
        return {
            success: false,
            error: error instanceof Error ? error.message : "Unknown error occurred",
        };
    }
}

export type DeleteStudentActionResult =
    | { success: true; data: DeleteStudentResult }
    | { success: false; error: string };

export async function deleteStudentAction(
    studentId: string
): Promise<DeleteStudentActionResult> {
    // Only a SuperAdmin can permanently delete Student accounts
    await requireRole(["super_admin"]);

    try {
        if (typeof studentId !== "string" || !studentId.trim()) {
            throw new Error("Invalid student ID.");
        }

        const result = await deleteStudent(studentId);

        revalidatePath("/super-admin");
        revalidatePath("/super-admin/levels");
        revalidatePath("/super-admin/batches");
        revalidatePath("/instructor/students");
        revalidatePath("/student/ranking");

        return { success: true, data: result };
    } catch (error) {
        return {
            success: false,
            error: error instanceof Error ? error.message : "Unknown error occurred",
        };
    }
}