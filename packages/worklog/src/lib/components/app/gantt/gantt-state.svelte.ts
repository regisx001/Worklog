import { getContext, setContext } from 'svelte';
import {
    type Ticket,
    type TicketStatus,
    TICKET_STATUS_ORDER,
    TICKET_STATUS_CONFIG
} from "$lib/components/app/types";
import { getTicketSort } from "$lib/hooks/ticket-sort.svelte";
import { Pending, TaskComplete, InProgress as InProgressIcon, CheckmarkFilled } from "carbon-icons-svelte";
import * as m from "$lib/paraglide/messages.js";
import { formatDate } from "$lib/utils/date-format";

export type RowItem =
    | { kind: "group"; status: TicketStatus; label: string; color: string; icon: any; count: number }
    | { kind: "ticket"; ticket: Ticket; color: string };

const statusIconMap: Record<TicketStatus, any> = {
    backlog: Pending,
    todo: TaskComplete,
    in_progress: InProgressIcon,
    done: CheckmarkFilled,
};

const statusColorMap: Record<TicketStatus, string> = {
    backlog: "#e5399e",
    todo: "#009d9a",
    in_progress: "#0f62fe",
    done: "#198038",
};

function startOfDay(d: Date): Date {
    return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

/** Format a local Date as "YYYY-MM-DD" (never UTC — no toISOString for user dates). */
function toDateKey(date: Date): string {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/** Parse a user date: "YYYY-MM-DD" as a local date, ISO datetimes as-is. */
function parseUserDate(value: string): Date {
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        const [y, m, d] = value.split("-").map(Number);
        return new Date(y, m - 1, d);
    }
    return new Date(value);
}

function getWeekNumber(d: Date): number {
    const oneJan = new Date(d.getFullYear(), 0, 1);
    const DAY_MS = 86400000;
    return Math.ceil(((d.getTime() - oneJan.getTime()) / DAY_MS + oneJan.getDay() + 1) / 7);
}

export class GanttState {
    DAY_MS = 86400000;
    ROW_H = 36;
    GROUP_H = 32;

    #ticketsHook: any;
    #ticketTypesApi: any;
    #sortHook = getTicketSort();
    #getSearchQuery: () => string;

    zoomLevel = $state<"day" | "week" | "month">("day");

    hoveredTicketId = $state<string | null>(null);
    tooltipX = $state(0);
    tooltipY = $state(0);

    leftPanelRef = $state<HTMLElement | null>(null);
    rightPanelRef = $state<HTMLElement | null>(null);
    canvasRef = $state<HTMLElement | null>(null);

    dragTicketId = $state<string | null>(null);

    constructor(ticketsHook: any, ticketTypesApi: any, getSearchQuery: () => string = () => "") {
        this.#ticketsHook = ticketsHook;
        this.#ticketTypesApi = ticketTypesApi;
        this.#getSearchQuery = getSearchQuery;
    }

    get filteredTickets(): Ticket[] {
        const q = this.#getSearchQuery();
        const tickets = q.trim()
            ? this.#ticketsHook.tickets.filter(
                (t: Ticket) =>
                    t.title.toLowerCase().includes(q.toLowerCase()) ||
                    t.description?.toLowerCase().includes(q.toLowerCase())
            )
            : this.#ticketsHook.tickets;

        return this.#sortHook.sortTickets(tickets);
    }

    get groupedTickets() {
        return TICKET_STATUS_ORDER.map((status) => ({
            status,
            label: TICKET_STATUS_CONFIG[status].label,
            icon: statusIconMap[status],
            color: statusColorMap[status],
            tickets: this.filteredTickets.filter((t: Ticket) => t.status === status),
        })).filter((g) => g.tickets.length > 0);
    }

    // Memoized (recomputed only when tickets/searchQuery change) so per-row
    // geometry math during drags doesn't rescan all tickets.
    timeRange = $derived.by(() => {
        const now = new Date();
        const tickets = this.filteredTickets;
        if (tickets.length === 0) {
            const s = startOfDay(new Date(now.getTime() - 7 * this.DAY_MS));
            const e = startOfDay(new Date(now.getTime() + 14 * this.DAY_MS));
            return { start: s, end: e };
        }
        let minDate = now.getTime();
        let maxDate = now.getTime();
        for (const t of tickets) {
            const start = parseUserDate(t.start_date ?? t.created_at).getTime();
            if (start < minDate) minDate = start;
            if (start > maxDate) maxDate = start;
            if (t.due_date) {
                const due = parseUserDate(t.due_date).getTime();
                if (due > maxDate) maxDate = due;
                if (due < minDate) minDate = due;
            }
        }
        const pad = 3 * this.DAY_MS;
        return {
            start: startOfDay(new Date(minDate - pad)),
            end: startOfDay(new Date(maxDate + pad + this.DAY_MS)),
        };
    });

    get totalDays() {
        return Math.max(1, Math.round((this.timeRange.end.getTime() - this.timeRange.start.getTime()) / this.DAY_MS));
    }

    /** Date of day index i from the range start — local day math, DST-safe. */
    dayAt(i: number): Date {
        const s = this.timeRange.start;
        return new Date(s.getFullYear(), s.getMonth(), s.getDate() + i);
    }

    get columns() {
        const cols: { label: string; subLabel: string; span: number; date: Date }[] = [];
        const s = this.timeRange.start;
        if (this.zoomLevel === "day") {
            for (let i = 0; i < this.totalDays; i++) {
                const d = new Date(s.getFullYear(), s.getMonth(), s.getDate() + i);
                cols.push({
                    label: formatDate(d, { weekday: "short" }),
                    subLabel: formatDate(d, { month: "short", day: "numeric" }),
                    span: 1, date: d,
                });
            }
        } else if (this.zoomLevel === "week") {
            let i = 0;
            while (i < this.totalDays) {
                const d = new Date(s.getFullYear(), s.getMonth(), s.getDate() + i);
                const span = Math.min(7, this.totalDays - i);
                cols.push({
                    label: m.gantt_week_number({ number: getWeekNumber(d) }),
                    subLabel: formatDate(d, { month: "short", day: "numeric" }),
                    span, date: d,
                });
                i += span;
            }
        } else {
            let i = 0;
            while (i < this.totalDays) {
                const d = new Date(s.getFullYear(), s.getMonth(), s.getDate() + i);
                const monthEnd = new Date(d.getFullYear(), d.getMonth() + 1, 0);
                const daysLeft = Math.round((monthEnd.getTime() - d.getTime()) / this.DAY_MS) + 1;
                const span = Math.min(daysLeft, this.totalDays - i);
                cols.push({
                    label: formatDate(d, { month: "long" }),
                    subLabel: d.getFullYear().toString(),
                    span, date: d,
                });
                i += span;
            }
        }
        return cols;
    }

    get colWidth() {
        return this.zoomLevel === "day" ? 48 : this.zoomLevel === "week" ? 28 : 10;
    }

    get timelineWidth() {
        return this.totalDays * this.colWidth;
    }

    // Memoized (recomputed only when tickets/searchQuery change) so the canvas
    // row loop doesn't re-slice/reduce on every render.
    flatRows = $derived.by(() => {
        const rows: RowItem[] = [];
        for (const g of this.groupedTickets) {
            rows.push({ kind: "group", status: g.status, label: g.label, color: g.color, icon: g.icon, count: g.tickets.length });
            for (const t of g.tickets) {
                const customType = this.#ticketTypesApi.types.find((tt: any) => tt.id === t.ticket_type);
                rows.push({ kind: "ticket", ticket: t, color: customType?.color || g.color });
            }
        }
        return rows;
    });

    get contentHeight() {
        return this.flatRows.reduce((h, r) => h + (r.kind === "group" ? this.GROUP_H : this.ROW_H), 0);
    }

    get todayOffset() {
        const now = new Date();
        return ((startOfDay(now).getTime() - this.timeRange.start.getTime()) / this.DAY_MS) * this.colWidth;
    }

    get hoveredTicket() {
        return this.hoveredTicketId ? this.filteredTickets.find((t: Ticket) => t.id === this.hoveredTicketId) ?? null : null;
    }

    getBarLeft(ticket: Ticket): number {
        const rangeStart = this.timeRange.start.getTime();
        const start = parseUserDate(ticket.start_date ?? ticket.created_at).getTime();
        return Math.max(0, (start - rangeStart) / this.DAY_MS) * this.colWidth;
    }

    getBarWidth(ticket: Ticket): number {
        const now = new Date();
        const start = parseUserDate(ticket.start_date ?? ticket.created_at).getTime();
        if (!ticket.due_date) {
            return Math.max(this.colWidth, ((now.getTime() - start) / this.DAY_MS) * this.colWidth);
        }
        const due = parseUserDate(ticket.due_date).getTime();
        return Math.max(this.colWidth, ((due - start) / this.DAY_MS) * this.colWidth);
    }

    getElapsedPercent(ticket: Ticket): number {
        const now = new Date();
        if (!ticket.due_date) return 100;
        const start = parseUserDate(ticket.start_date ?? ticket.created_at).getTime();
        const due = parseUserDate(ticket.due_date).getTime();
        if (due <= start) return 100;
        return Math.min(100, Math.max(0, ((now.getTime() - start) / (due - start)) * 100));
    }

    isOverdue(ticket: Ticket): boolean {
        const now = new Date();
        if (!ticket.due_date || ticket.status === "done") return false;
        // Due today is not overdue — compare local date keys
        return parseUserDate(ticket.due_date).getTime() < startOfDay(now).getTime();
    }

    getDaysLeft(ticket: Ticket): string {
        const now = new Date();
        if (!ticket.due_date) return m.gantt_no_due_date();
        const diff = Math.round(
            (parseUserDate(ticket.due_date).getTime() - startOfDay(now).getTime()) / this.DAY_MS,
        );

        if (ticket.status === "done") {
            return m.gantt_completed();
        }

        if (diff < 0) return m.gantt_days_overdue({ count: Math.abs(diff) });
        if (diff === 0) return m.table_due_today();
        if (diff === 1) return m.table_tomorrow();
        return m.gantt_days_left({ count: diff });
    }

    handleBarHover(e: MouseEvent, ticketId: string) {
        this.hoveredTicketId = ticketId;
        this.tooltipX = e.clientX;
        this.tooltipY = e.clientY;
    }

    handleBarLeave() {
        this.hoveredTicketId = null;
    }

    getDragDueDate(barLeftPx: number, barWidthPx: number): string {
        const rightPx = barLeftPx + barWidthPx;
        const dayOffset = Math.round(rightPx / this.colWidth);
        const s = this.timeRange.start;
        return toDateKey(new Date(s.getFullYear(), s.getMonth(), s.getDate() + dayOffset));
    }

    getDragStartDate(barLeftPx: number): string {
        const dayOffset = Math.round(barLeftPx / this.colWidth);
        const s = this.timeRange.start;
        return toDateKey(new Date(s.getFullYear(), s.getMonth(), s.getDate() + dayOffset));
    }

    async updateDueDate(ticketId: string, dueDate: string) {
        await this.#ticketsHook.update(ticketId, { due_date: dueDate });
    }

    async updateStartDate(ticketId: string, startDate: string) {
        await this.#ticketsHook.update(ticketId, { start_date: startDate });
    }
}

const GANTT_KEY = Symbol('gantt');

export function setGanttState(state: GanttState) {
    setContext(GANTT_KEY, state);
}

export function getGanttState(): GanttState {
    return getContext<GanttState>(GANTT_KEY);
}
