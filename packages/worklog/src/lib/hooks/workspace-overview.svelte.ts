import { getDb, TicketRepo, EventRepo, BoardRepo } from '$lib/db';

export interface OverviewMetrics {
    activeBoards: number;
    totalTickets: number;
    completionRate: number;
    overdueCount: number;
}

export interface StatusCount {
    status: string;
    count: number;
    percentage: number;
}

export interface BoardTicketCount {
    boardId: string;
    boardName: string;
    openCount: number;
}

export interface UpcomingDeadline {
    id: string;
    title: string;
    priority: string;
    dueDate: string;
    boardName: string;
}

export interface OverdueBreakdown {
    priority: string;
    count: number;
}

export interface LabelFrequency {
    label: string;
    count: number;
}

export interface RecentActivityItem {
    id: string;
    eventType: string;
    payload: Record<string, unknown>;
    timestamp: string;
}

export interface TimelinePoint {
    date: string;
    created: number;
    completed: number;
}

export interface OverviewData {
    metrics: OverviewMetrics;
    statusBreakdown: StatusCount[];
    busiestBoards: BoardTicketCount[];
    upcomingDeadlines: UpcomingDeadline[];
    recentActivity: RecentActivityItem[];
    overdueBreakdown: OverdueBreakdown[];
    topLabels: LabelFrequency[];
    progressTimeline: TimelinePoint[];
}

/** Format a local Date as "YYYY-MM-DD" (local, never UTC). */
function toDateKey(date: Date): string {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function getWorkspaceOverview(getWorkspacePath: () => string | null) {
    let _data = $state<OverviewData | null>(null);
    let _loading = $state(false);
    let _error = $state<string | null>(null);
    // Guards against overlapping loads (e.g. rapid workspace switches):
    // only the most recent request may write results.
    let _requestId = 0;

    async function load() {
        const workspacePath = getWorkspacePath();
        if (!workspacePath) {
            _data = null;
            return;
        }

        const requestId = ++_requestId;
        _loading = true;
        _error = null;

        try {
            const db = await getDb(workspacePath);
            if (requestId !== _requestId) return;

            // Fetch all data in parallel
            const [allTickets, boards, statusCounts, upcoming, events] =
                await Promise.all([
                    TicketRepo.listAllTickets(db),
                    BoardRepo.listBoards(db, { archived: false }),
                    TicketRepo.countAllTicketsByStatus(db),
                    TicketRepo.getUpcomingDeadlines(db, 10),
                    EventRepo.listEvents(db, { desc: true, limit: 30 }),
                ]);
            if (requestId !== _requestId) return;

            const boardMap = new Map(boards.map((b) => [b.id, b]));
            // Exclude tickets that belong to archived boards from all metrics
            const activeTickets = allTickets.filter((t) =>
                boardMap.has(t.board_id),
            );

            // ── Metrics ─────────────────────────────────────────────────────
            const totalTickets = Object.values(statusCounts).reduce(
                (sum, count) => sum + count,
                0,
            );
            const doneTickets = statusCounts['done'] ?? 0;
            const completionRate =
                totalTickets > 0
                    ? Math.round((doneTickets / totalTickets) * 100)
                    : 0;

            // Overdue (local dates, active boards only): due before today
            const todayKey = toDateKey(new Date());
            const overdueByPriority = new Map<string, number>();
            let overdueCount = 0;
            for (const t of activeTickets) {
                if (t.due_date && t.due_date < todayKey && t.status !== 'done') {
                    overdueByPriority.set(
                        t.priority,
                        (overdueByPriority.get(t.priority) ?? 0) + 1,
                    );
                    overdueCount++;
                }
            }

            const metrics: OverviewMetrics = {
                activeBoards: boards.length,
                totalTickets,
                completionRate,
                overdueCount,
            };

            // ── Status Breakdown ─────────────────────────────────────────────
            const STATUS_ORDER = ['backlog', 'todo', 'in_progress', 'done'];
            const statusBreakdown: StatusCount[] = STATUS_ORDER.map((status) => {
                const count = statusCounts[status] ?? 0;
                return {
                    status,
                    count,
                    percentage:
                        totalTickets > 0
                            ? Math.round((count / totalTickets) * 100)
                            : 0,
                };
            });

            // ── Busiest Boards ──────────────────────────────────────────────
            const boardOpenCounts = new Map<string, number>();
            for (const t of activeTickets) {
                if (t.status !== 'done') {
                    boardOpenCounts.set(t.board_id, (boardOpenCounts.get(t.board_id) ?? 0) + 1);
                }
            }
            const busiestBoards: BoardTicketCount[] = [...boardOpenCounts.entries()]
                .map(([boardId, count]) => ({
                    boardId,
                    boardName: boardMap.get(boardId)?.name ?? '',
                    openCount: count,
                }))
                .sort((a, b) => b.openCount - a.openCount)
                .slice(0, 5);

            // ── Upcoming Deadlines ──────────────────────────────────────────
            const upcomingDeadlines: UpcomingDeadline[] = upcoming
                .filter((t) => boardMap.has(t.board_id))
                .map((t) => ({
                    id: t.id,
                    title: t.title,
                    priority: t.priority,
                    dueDate: t.due_date ?? '',
                    boardName: boardMap.get(t.board_id)?.name ?? '',
                }));

            // ── Overdue Breakdown ───────────────────────────────────────────
            // Single map: ensure p1, p2, p3 all appear even if zero
            const priorityOrder = ['p1', 'p2', 'p3'];
            const fullOverdueBreakdown: OverdueBreakdown[] = priorityOrder.map((p) => ({
                priority: p,
                count: overdueByPriority.get(p) ?? 0,
            }));

            // ── Top Labels ──────────────────────────────────────────────────
            const labelCounts = new Map<string, number>();
            for (const t of activeTickets) {
                for (const label of t.labels) {
                    labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
                }
            }
            const topLabels: LabelFrequency[] = [...labelCounts.entries()]
                .map(([label, count]) => ({ label, count }))
                .sort((a, b) => b.count - a.count)
                .slice(0, 5);

            // ── Recent Activity ─────────────────────────────────────────────
            const recentActivity: RecentActivityItem[] = events.map((e) => ({
                id: e.id,
                eventType: e.event_type,
                payload: e.payload,
                timestamp: e.created_at,
            }));

            // ── Progress Timeline (last 30 days) ────────────────────────────
            const now = new Date();
            const dayMap = new Map<string, { created: number; completed: number }>();
            for (let i = 29; i >= 0; i--) {
                const d = new Date(now);
                d.setDate(d.getDate() - i);
                const key = d.toISOString().slice(0, 10);
                dayMap.set(key, { created: 0, completed: 0 });
            }

            // Count created tickets per day from ticket created_at
            for (const t of activeTickets) {
                const day = t.created_at.slice(0, 10);
                if (dayMap.has(day)) {
                    dayMap.get(day)!.created++;
                }
            }

            // Count completions from events (ticket_moved to done).
            // Events are fetched newest-first; the first done-move seen per
            // ticket is its most recent completion, so done -> in_progress ->
            // done counts at most once per ticket. Skip tickets on archived
            // boards. Payload structure: { before: { status }, after: { status } }
            const archivedTicketIds = new Set(
                allTickets
                    .filter((t) => !boardMap.has(t.board_id))
                    .map((t) => t.id),
            );
            const completionEvents = await EventRepo.listEvents(db, {
                event_type: 'ticket_moved' as any,
                desc: true,
                limit: 500,
            });
            if (requestId !== _requestId) return;
            const lastDoneDay = new Map<string, string>();
            for (const e of completionEvents) {
                if (archivedTicketIds.has(e.entity_id)) continue;
                const payload = e.payload as Record<string, any>;
                const toStatus = payload.after?.status;
                if (toStatus === 'done' && !lastDoneDay.has(e.entity_id)) {
                    lastDoneDay.set(e.entity_id, e.created_at.slice(0, 10));
                }
            }
            for (const day of lastDoneDay.values()) {
                if (dayMap.has(day)) {
                    dayMap.get(day)!.completed++;
                }
            }

            // Fallback: count done tickets by updated_at for data imported
            // without events (e.g. initial seed, file import)
            for (const t of activeTickets) {
                if (t.status === 'done' && !lastDoneDay.has(t.id)) {
                    const day = t.updated_at.slice(0, 10);
                    if (dayMap.has(day)) {
                        dayMap.get(day)!.completed++;
                    }
                }
            }

            const progressTimeline: TimelinePoint[] = [...dayMap.entries()].map(([date, counts]) => ({
                date,
                created: counts.created,
                completed: counts.completed,
            }));

            _data = {
                metrics,
                statusBreakdown,
                busiestBoards,
                upcomingDeadlines,
                recentActivity,
                overdueBreakdown: fullOverdueBreakdown,
                topLabels,
                progressTimeline,
            };
        } catch (e) {
            if (requestId === _requestId) {
                _error = String(e);
                console.error('[workspace-overview] Failed to load:', e);
            }
        } finally {
            if (requestId === _requestId) _loading = false;
        }
    }

    return {
        get data() { return _data; },
        get loading() { return _loading; },
        get error() { return _error; },
        load,
    };
}
