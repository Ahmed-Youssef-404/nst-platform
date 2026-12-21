-- CreateEnum
CREATE TYPE "AccountStatus" AS ENUM ('ACTIVE', 'SOFT_DELETED', 'DELETING');

-- CreateEnum
CREATE TYPE "UserDeletionTargetType" AS ENUM ('STUDENT', 'INSTRUCTOR');

-- CreateEnum
CREATE TYPE "UserDeletionStatus" AS ENUM ('IN_PROGRESS', 'FAILED', 'COMPLETED');

-- AlterTable
ALTER TABLE "instructors" ADD COLUMN     "deletedAt" TIMESTAMP(3),
ADD COLUMN     "deletedById" TEXT,
ADD COLUMN     "status" "AccountStatus" NOT NULL DEFAULT 'ACTIVE';

-- AlterTable
ALTER TABLE "students" ADD COLUMN     "deletedAt" TIMESTAMP(3),
ADD COLUMN     "deletedById" TEXT,
ADD COLUMN     "status" "AccountStatus" NOT NULL DEFAULT 'ACTIVE';

-- CreateTable
CREATE TABLE "student_suspension_windows" (
    "id" TEXT NOT NULL,
    "studentId" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "student_suspension_windows_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "deleted_instructor_snapshots" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "deletedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "deleted_instructor_snapshots_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user_deletion_logs" (
    "id" TEXT NOT NULL,
    "targetType" "UserDeletionTargetType" NOT NULL,
    "targetId" TEXT NOT NULL,
    "authUserId" TEXT,
    "status" "UserDeletionStatus" NOT NULL DEFAULT 'IN_PROGRESS',
    "storageDeleted" BOOLEAN NOT NULL DEFAULT false,
    "dbDeleted" BOOLEAN NOT NULL DEFAULT false,
    "authDeleted" BOOLEAN NOT NULL DEFAULT false,
    "attemptCount" INTEGER NOT NULL DEFAULT 1,
    "lastError" TEXT,
    "requestedById" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "user_deletion_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "student_suspension_windows_studentId_startedAt_idx" ON "student_suspension_windows"("studentId", "startedAt");

-- CreateIndex
CREATE UNIQUE INDEX "student_suspension_windows_one_open_per_student_idx" ON "student_suspension_windows"("studentId") WHERE "endedAt" IS NULL;

-- CreateIndex
CREATE INDEX "user_deletion_logs_status_idx" ON "user_deletion_logs"("status");

-- CreateIndex
CREATE UNIQUE INDEX "user_deletion_logs_targetType_targetId_key" ON "user_deletion_logs"("targetType", "targetId");

-- CreateIndex
CREATE INDEX "instructors_status_idx" ON "instructors"("status");

-- CreateIndex
CREATE INDEX "students_status_idx" ON "students"("status");

-- CreateIndex
CREATE INDEX "students_groupId_status_idx" ON "students"("groupId", "status");

-- AddForeignKey
ALTER TABLE "student_suspension_windows" ADD CONSTRAINT "student_suspension_windows_studentId_fkey" FOREIGN KEY ("studentId") REFERENCES "students"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddConstraint
ALTER TABLE "student_suspension_windows" ADD CONSTRAINT "student_suspension_windows_endedAt_after_startedAt_chk" CHECK ("endedAt" IS NULL OR "endedAt" >= "startedAt");

