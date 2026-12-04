import { lazy, Suspense } from 'react'
import { SkeletonRows } from '../../ui'

const Users = lazy(() => import('./UsersPage').then((m) => ({ default: m.UsersPage })))
const Invites = lazy(() => import('./InvitesPage').then((m) => ({ default: m.InvitesPage })))
const Projects = lazy(() => import('./ProjectsAdminPage').then((m) => ({ default: m.ProjectsAdminPage })))
const Audit = lazy(() => import('./AuditPage').then((m) => ({ default: m.AuditPage })))
const Status = lazy(() => import('./StatusPage').then((m) => ({ default: m.StatusPage })))
const Usage = lazy(() => import('./UsagePage').then((m) => ({ default: m.UsagePage })))
const Backups = lazy(() => import('./BackupsPage').then((m) => ({ default: m.BackupsPage })))
const Embedding = lazy(() => import('./EmbeddingAdminPage').then((m) => ({ default: m.EmbeddingAdminPage })))
const Judge = lazy(() => import('./JudgeAdminPage').then((m) => ({ default: m.JudgeAdminPage })))
const Jobs = lazy(() => import('./JobsPage').then((m) => ({ default: m.JobsPage })))

const fallback = <SkeletonRows rows={4} />

/** Route elements of `/admin/*` (instance admin); each page is its own chunk. */
export function AdminUsersPage() {
  return (
    <Suspense fallback={fallback}>
      <Users />
    </Suspense>
  )
}
export function AdminInvitesPage() {
  return (
    <Suspense fallback={fallback}>
      <Invites />
    </Suspense>
  )
}
export function AdminProjectsPage() {
  return (
    <Suspense fallback={fallback}>
      <Projects />
    </Suspense>
  )
}
export function AdminEmbeddingPage() {
  return (
    <Suspense fallback={fallback}>
      <Embedding />
    </Suspense>
  )
}
export function AdminJudgePage() {
  return (
    <Suspense fallback={fallback}>
      <Judge />
    </Suspense>
  )
}
export function AdminJobsPage() {
  return (
    <Suspense fallback={fallback}>
      <Jobs />
    </Suspense>
  )
}
export function AdminBackupsPage() {
  return (
    <Suspense fallback={fallback}>
      <Backups />
    </Suspense>
  )
}
export function AdminAuditPage() {
  return (
    <Suspense fallback={fallback}>
      <Audit />
    </Suspense>
  )
}
export function AdminStatusPage() {
  return (
    <Suspense fallback={fallback}>
      <Status />
    </Suspense>
  )
}
export function AdminUsagePage() {
  return (
    <Suspense fallback={fallback}>
      <Usage />
    </Suspense>
  )
}
