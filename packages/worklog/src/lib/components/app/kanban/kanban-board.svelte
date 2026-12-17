<!-- src/lib/components/app/kanban/kanban-board.svelte -->
<script lang="ts">
    import { InlineNotification } from "carbon-components-svelte";
    import KanbanColumn from "./kanban-column.svelte";
    import TicketAddEditModal from "./ticket-add-edit-modal.svelte";
    import TicketDeleteConfirm from "./ticket-delete-confirm.svelte";
    import TicketPreviewSheet from "./ticket-preview-sheet.svelte";
    import { getWorkspaceShellContext } from "$lib/hooks/workspace-shell-context";
    import { getTickets } from "$lib/hooks/tickets.svelte";
    import {
        type Ticket,
        type TicketStatus,
        type Comment,
        TICKET_STATUS_CONFIG,
        TICKET_STATUS_ORDER,
    } from "$lib/components/app/types";
    import { getDb, SettingsRepo, TicketRepo } from "$lib/db";
    import * as m from "$lib/paraglide/messages.js";

    type Column = {
        status: TicketStatus;
        label: string;
        accentColor: string;
        tickets: Ticket[];
    };

    let { searchQuery = "" }: { searchQuery?: string } = $props();

    const shell = getWorkspaceShellContext();
    const getWorkspacePath = () => shell.workspace.path;
    const getBoardId = () => shell.boardsApi.active?.id ?? null;

    const ticketsHook = getTickets(getWorkspacePath, getBoardId);

    let actionError = $state<string | null>(null);

    // Loading is now handled by the parent component (+page.svelte)

    // ── Column definitions from config ─────────────────────────────────────────
    function getStatusLabel(status: TicketStatus) {
        switch (status) {
            case "backlog":
                return m.status_backlog();
            case "todo":
                return m.status_todo();
            case "in_progress":
                return m.status_in_progress();
            case "done":
                return m.status_done();
        }
    }

    const columnsDef = $derived(
        TICKET_STATUS_ORDER.map((status) => ({
            status,
            label: getStatusLabel(status),
            accentColor: TICKET_STATUS_CONFIG[status].accentColor,
        })),
    );

    let columns = $derived(
        columnsDef.map((def) => {
            // Always render in position order: drop positions are computed
            // from the visual order, so applying the global sort hook here
            // would desync DnD from persisted positions. The hook's tickets
            // are already ordered by position.
            const columnTickets = ticketsHook.tickets.filter(
                (ticket) => ticket.status === def.status,
            );
            return {
                ...def,
                tickets: columnTickets,
            };
        }),
    );

    const filteredColumns = $derived(
        columns.map((col) => ({
            ...col,
            tickets: searchQuery.trim()
                ? col.tickets.filter(
                      (t) =>
                          t.title
                              .toLowerCase()
                              .includes(searchQuery.toLowerCase()) ||
                          t.description
                              ?.toLowerCase()
                              .includes(searchQuery.toLowerCase()) ||
                          t.labels?.some((tag) =>
                              tag
                                  .toLowerCase()
                                  .includes(searchQuery.toLowerCase()),
                          ),
                  )
                : col.tickets,
        })),
    );

    // ── DnD handlers ───────────────────────────────────────────────────────────
    const POSITION_STEP = 100;

    /**
     * Position for a ticket dropped at `newIndex` inside `items` (which
     * already contains the moved ticket), or null when the neighbouring
     * positions no longer leave room (head drift / midpoint precision
     * exhausted) and the column needs a rebalance.
     */
    function computeDropPosition(
        items: Array<{ position?: number }>,
        newIndex: number,
    ): number | null {
        if (items.length <= 1) return 1000;
        if (newIndex === 0) {
            const next = items[1].position ?? 1000;
            return next > POSITION_STEP ? next - POSITION_STEP : null;
        }
        if (newIndex === items.length - 1) {
            return (items[newIndex - 1].position ?? 0) + POSITION_STEP;
        }
        const prev = items[newIndex - 1].position ?? 0;
        const next = items[newIndex + 1].position ?? 0;
        if (next - prev < 1) return null;
        return (prev + next) / 2;
    }

    /**
     * Rewrite the whole target status with clean positions
     * ((i + 1) * POSITION_STEP), inserting the moved ticket at
     * `insertIndex` (Number.POSITIVE_INFINITY = very end, past any
     * not-yet-loaded tickets). The moved ticket goes through
     * ticketsHook.update (keeps undo + lifecycle events for the user's
     * move); the bulk fix for the other tickets is written straight to
     * the repo so it does not spam the undo history, then the hook is
     * reloaded. Tradeoff: the rebalance itself is not undoable and
     * load() resets each column to its first page.
     */
    async function rebalanceColumn(
        status: TicketStatus,
        movedTicketId: string,
        insertIndex: number,
    ) {
        const workspacePath = getWorkspacePath();
        const boardId = getBoardId();
        const moved = ticketsHook.tickets.find((t) => t.id === movedTicketId);
        if (!workspacePath || !boardId || !moved) return;

        const db = await getDb(workspacePath);
        const others = (
            await TicketRepo.listTickets(db, boardId, { status })
        ).filter((t) => t.id !== movedTicketId);

        const index = Math.min(insertIndex, others.length);
        const ordered = [
            ...others.slice(0, index),
            moved,
            ...others.slice(index),
        ];

        const positionFor = (i: number) => (i + 1) * POSITION_STEP;
        const movedIndex = ordered.findIndex((t) => t.id === movedTicketId);

        await ticketsHook.update(movedTicketId, {
            status,
            position: positionFor(movedIndex),
        });

        for (let i = 0; i < ordered.length; i++) {
            if (ordered[i].id === movedTicketId) continue;
            const position = positionFor(i);
            if (ordered[i].position !== position) {
                await TicketRepo.updateTicket(db, ordered[i].id, { position });
            }
        }

        await ticketsHook.load();
    }

    function makeHandlers(targetStatus: TicketStatus) {
        return {
            consider(_e: CustomEvent) {
                actionError = null;
            },
            finalize(e: CustomEvent) {
                void (async () => {
                    try {
                        const detail = e.detail as {
                            info?: { id?: string };
                            items?: Array<{ id?: string; position?: number }>;
                        };
                        const movedTicketId = detail.info?.id;

                        if (!movedTicketId || !detail.items) {
                            return;
                        }

                        // finalize fires on multiple zones; only destination should persist.
                        const newIndex = detail.items.findIndex(
                            (item) => item.id === movedTicketId,
                        );

                        if (newIndex === -1) {
                            return;
                        }

                        const items = detail.items;
                        const dropAtEnd = newIndex === items.length - 1;

                        // Tickets of the target status currently loaded in
                        // the hook (unfiltered), excluding the moved one.
                        const loadedOthers = ticketsHook.tickets.filter(
                            (t) =>
                                t.status === targetStatus &&
                                t.id !== movedTicketId,
                        ).length;
                        const hasUnloaded =
                            (ticketsHook.counts[targetStatus] ?? 0) >
                            loadedOthers;

                        let position = computeDropPosition(items, newIndex);

                        if (dropAtEnd && hasUnloaded) {
                            // Dropping at the end of a partially loaded
                            // column: the real end includes tickets that
                            // are not loaded yet — rebalance instead of
                            // writing a bogus position.
                            position = null;
                        }

                        if (position !== null) {
                            await ticketsHook.update(movedTicketId, {
                                status: targetStatus,
                                position,
                            });
                        } else {
                            await rebalanceColumn(
                                targetStatus,
                                movedTicketId,
                                dropAtEnd
                                    ? Number.POSITIVE_INFINITY
                                    : newIndex,
                            );
                        }
                    } catch (error) {
                        actionError = String(error);
                    }
                })();
            },
        };
    }

    // ── Modal state (Add / Edit) ───────────────────────────────────────────────
    let modalOpen = $state(false);
    let editTicket = $state<Ticket | null>(null);
    let targetStatus = $state<TicketStatus>("todo");

    // ── Preview sheet state ───────────────────────────────────────────────────
    let previewOpen = $state(false);
    // Store only the ID so the sheet always reads the live ticket from the store
    let previewTicketId = $state<string | null>(null);
    const previewTicket = $derived(
        previewTicketId
            ? (ticketsHook.tickets.find((t) => t.id === previewTicketId) ??
                  null)
            : null,
    );

    function openPreviewSheet(ticket: Ticket) {
        previewTicketId = ticket.id;
        previewOpen = true;
    }

    function openAddModal(status: TicketStatus) {
        editTicket = null;
        targetStatus = status;
        actionError = null;
        modalOpen = true;
    }

    function openEditModal(ticket: Ticket) {
        editTicket = ticket;
        actionError = null;
        modalOpen = true;
    }

    async function handleSubmit(data: any) {
        const board_id = getBoardId();
        if (!board_id) {
            // Reject so TicketAddEditModal keeps the form open and shows
            // the error instead of closing as if it had succeeded.
            throw new Error("No board selected — cannot save the ticket.");
        }
        actionError = null;
        if (data.id) {
            await ticketsHook.update(data.id, {
                title: data.title,
                description: data.description,
                priority: data.priority,
                ticket_type: data.ticketType,
                start_date: data.startDate || null,
                due_date: data.dueDate || null,
                labels: data.tags,
            });
        } else {
            await ticketsHook.create({
                board_id,
                title: data.title,
                description: data.description,
                status: data.status,
                priority: data.priority,
                ticket_type: data.ticketType,
                start_date: data.startDate || null,
                due_date: data.dueDate || null,
                labels: data.tags,
            });
        }
    }

    let deleteTicketTarget = $state<Ticket | null>(null);
    let deleteTicketModalOpen = $state(false);

    function promptDeleteTicket(id: string) {
        const t = ticketsHook.tickets.find((t) => t.id === id);
        if (t) {
            deleteTicketTarget = t;
            deleteTicketModalOpen = true;
        }
    }

    async function confirmDeleteTicket() {
        if (!deleteTicketTarget) return;
        try {
            actionError = null;
            await ticketsHook.remove(deleteTicketTarget.id);
        } catch (error) {
            actionError = String(error);
        } finally {
            deleteTicketModalOpen = false;
            deleteTicketTarget = null;
        }
    }

    async function handleStatusChange(id: string, status: TicketStatus) {
        try {
            actionError = null;
            await ticketsHook.update(id, { status });
        } catch (error) {
            actionError = String(error);
        }
    }

    async function handleAddComment(ticketId: string, body: string) {
        const workspacePath = shell.workspace.path;
        if (!workspacePath) return;

        // Resolve the author name from settings; fall back to "Anonymous"
        let author = "Anonymous";
        try {
            const db = await getDb(workspacePath);
            const settings = await SettingsRepo.getSettings(db);
            author = settings.author_name?.trim() || "Anonymous";
        } catch {
            // Silently use fallback
        }

        const comment: Comment = {
            author,
            body,
            timestamp: new Date().toISOString(),
        };

        await ticketsHook.addComment(ticketId, comment);
    }

    // ── Stats (exclude backlog from progress) ─────────────────────────────────
    const activeTickets = $derived(
        columns
            .filter((c) => c.status !== "backlog")
            .reduce((s, c) => s + c.tickets.length, 0),
    );
    const doneCount = $derived(
        columns.find((c) => c.status === "done")?.tickets.length ?? 0,
    );
    const progress = $derived(
        activeTickets > 0 ? Math.round((doneCount / activeTickets) * 100) : 0,
    );
    const totalTickets = $derived(
        columns.reduce((s, c) => s + c.tickets.length, 0),
    );

    // Listen for create-ticket events from the command palette / shortcuts
    $effect(() => {
        const handler = () => openAddModal("todo");
        window.addEventListener("worklog:create-ticket", handler);
        return () =>
            window.removeEventListener("worklog:create-ticket", handler);
    });
</script>

<!-- ── Board Shell ─────────────────────────────────────────────────────────── -->
<div class="board-shell">
    <!-- Stats strip -->
    <div class="board-stats-strip">
        <span class="stats-text"
            >{m.kanban_stats_done({
                done: doneCount,
                total: activeTickets,
            })}</span
        >
        <div class="progress-bar">
            <div class="progress-fill" style="width: {progress}%"></div>
        </div>
        {#if totalTickets !== activeTickets}
            <span class="stats-text stats-backlog"
                >{m.kanban_stats_backlog({
                    count: totalTickets - activeTickets,
                })}</span
            >
        {/if}
    </div>

    {#if searchQuery && filteredColumns.every((c) => c.tickets.length === 0)}
        <InlineNotification
            kind="info"
            title={m.kanban_no_results_title()}
            subtitle={m.kanban_no_results_subtitle({ query: searchQuery })}
            hideCloseButton
        />
    {/if}

    {#if actionError}
        <InlineNotification
            kind="error"
            title={m.kanban_action_error_title()}
            subtitle={actionError}
            hideCloseButton
        />
    {/if}

    <!-- Columns -->
    <div
        class="board-columns"
        class:scroll-locked={previewOpen}
        role="main"
        aria-label={m.kanban_board_aria()}
    >
        {#each filteredColumns as col (col.status)}
            {@const handlers = makeHandlers(col.status)}
            <KanbanColumn
                label={col.label}
                status={col.status}
                tickets={col.tickets}
                totalCount={ticketsHook.counts[col.status]}
                loadedCount={ticketsHook.tickets.filter(
                    (t) => t.status === col.status,
                ).length}
                accentColor={col.accentColor}
                isLoading={ticketsHook.loading}
                onconsider={handlers.consider}
                onfinalize={handlers.finalize}
                onloadMore={ticketsHook.loadMore}
                onAddTicket={openAddModal}
                onEditTicket={openEditModal}
                onDeleteTicket={promptDeleteTicket}
                onStatusChange={handleStatusChange}
                onPreviewTicket={openPreviewSheet}
            />
        {/each}
    </div>
</div>

<!-- ── Add / Edit Modal ──────────────────────────────────────────────────────── -->
<TicketAddEditModal
    bind:open={modalOpen}
    ticket={editTicket}
    defaultStatus={targetStatus}
    onSubmit={handleSubmit}
/>

<TicketDeleteConfirm
    bind:open={deleteTicketModalOpen}
    ticketTitle={deleteTicketTarget?.title ?? ""}
    onConfirm={confirmDeleteTicket}
/>

<!-- ── Ticket Preview Sheet ──────────────────────────────────────────────────── -->
<TicketPreviewSheet
    bind:open={previewOpen}
    ticket={previewTicket}
    onEdit={(t) => {
        previewOpen = false;
        openEditModal(t);
    }}
    onDelete={(id) => {
        previewOpen = false;
        promptDeleteTicket(id);
    }}
    onStatusChange={handleStatusChange}
    onAddComment={handleAddComment}
/>

<style>
    .board-shell {
        display: flex;
        flex-direction: column;
        height: 100%;
        background: var(--cds-ui-background);
    }

    /* Columns scroll area */
    .board-columns {
        display: flex;
        gap: 1rem;
        padding: 1rem;
        overflow-x: auto;
        overflow-y: hidden;
        flex: 1;
        min-height: 0;

        /* Nice momentum scroll on macOS/iOS */
        -webkit-overflow-scrolling: touch;
        scrollbar-width: thin;
        scrollbar-color: var(--cds-ui-04) transparent;
    }

    .board-columns::-webkit-scrollbar {
        height: 6px;
    }
    .board-columns::-webkit-scrollbar-track {
        background: transparent;
    }
    .board-columns::-webkit-scrollbar-thumb {
        background: var(--cds-ui-04);
        border-radius: 3px;
    }

    /* Hide scrollbar when preview sheet is open — Webkit renders native
       scrollbars above position:fixed elements, so we must remove them. */
    .board-columns.scroll-locked {
        overflow: hidden;
    }

    /* Stats strip */
    .board-stats-strip {
        display: flex;
        align-items: center;
        gap: 0.75rem;
        padding: 0.375rem 1rem;
        border-bottom: 1px solid var(--cds-ui-03);
        flex-shrink: 0;
        background: var(--cds-ui-background);
    }

    .stats-text {
        font-size: 0.75rem;
        color: var(--cds-text-02);
        white-space: nowrap;
    }

    .stats-backlog {
        opacity: 0.7;
    }

    .progress-bar {
        width: 100px;
        height: 4px;
        background: var(--cds-ui-03);
        border-radius: 2px;
        overflow: hidden;
    }

    .progress-fill {
        height: 100%;
        background: var(--cds-support-02);
        border-radius: 2px;
        transition: width 0.4s ease;
    }
</style>
