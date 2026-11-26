import { ref, computed, watch } from "vue"
import { call, toast } from "frappe-ui"

const WAREHOUSE_KEY = "picking.warehouse"

function readSavedWarehouse() {
	try {
		return localStorage.getItem(WAREHOUSE_KEY) || ""
	} catch {
		return ""
	}
}

function saveWarehouse(name) {
	try {
		localStorage.setItem(WAREHOUSE_KEY, name)
	} catch {}
}

const STATUS_LABELS = {
	deliverable: "Lieferbar",
	partial: "Teilweise lieferbar",
	blocked: "Nicht lieferbar",
	in_progress: "In Bearbeitung",
	ready: "Versandbereit",
}
const STATUS_THEMES = { deliverable: "green", partial: "amber", blocked: "red", in_progress: "blue", ready: "green" }

// Data sources of this page:
// - warehouses: Document List of non-group, enabled warehouses
// - worklist: API Resource picking.api.get_worklist, loaded for the chosen warehouse
export default function setup({ router, warehouses, worklist }) {
	const warehouse = ref(readSavedWarehouse())
	const filter = ref("all")
	const opening = ref("")

	// Preselect the first warehouse when none was remembered.
	watch(
		() => warehouses.data,
		(data) => {
			if (!warehouse.value && data?.length) warehouse.value = data[0].name
		},
		{ immediate: true },
	)

	const warehouseOptions = computed(() => (warehouses.data || []).map((row) => row.name))
	const rows = computed(() => worklist.data?.rows || [])
	const loading = computed(() => Boolean(worklist.loading))
	const orderMode = computed(() => Boolean(worklist.data?.order_mode))
	const allowPartial = computed(() => Boolean(worklist.data?.allow_partial))
	const pageTitle = computed(() => (orderMode.value ? "Picking · Aufträge" : "Picking · Lieferscheine"))
	const firstHeader = computed(() => (orderMode.value ? "Auftrag" : "Lieferschein"))
	const emptyTitle = computed(() => (orderMode.value ? "Keine Aufträge" : "Keine Lieferscheine"))

	function loadRows() {
		if (warehouse.value) worklist.submit({ warehouse: warehouse.value })
	}

	watch(
		warehouse,
		(name) => {
			saveWarehouse(name)
			loadRows()
		},
		{ immediate: true },
	)

	function isSelectable(row) {
		if (row.kind === "note") return true
		return (
			row.status === "deliverable" ||
			row.status === "in_progress" ||
			row.status === "ready" ||
			(row.status === "partial" && allowPartial.value)
		)
	}

	// In note mode every note can be opened; "pickbar" there means deliverable.
	// Rows that are ready to ship have their own tab and are not counted as pickbar.
	function isReady(row) {
		if (row.status === "ready") return false
		if (row.kind === "note") return row.status === "deliverable" || row.status === "in_progress"
		return isSelectable(row)
	}

	const shippingCount = computed(() => rows.value.filter((row) => row.status === "ready").length)

	const tabOptions = computed(() => [
		{ label: `Alle ${rows.value.length}`, value: "all" },
		{ label: `Pickbar ${rows.value.filter(isReady).length}`, value: "ready" },
		{ label: `Versandbereit ${shippingCount.value}`, value: "shipping" },
		{ label: `Nicht pickbar ${rows.value.filter((row) => !isReady(row) && row.status !== "ready").length}`, value: "blocked" },
	])

	const filteredRows = computed(() => {
		if (filter.value === "ready") return rows.value.filter(isReady)
		if (filter.value === "shipping") return rows.value.filter((row) => row.status === "ready")
		if (filter.value === "blocked") return rows.value.filter((row) => !isReady(row) && row.status !== "ready")
		return rows.value
	})

	// Rows grouped under a date heading. Past delivery dates of orders form one "Überfällig" group.
	const groups = computed(() => {
		const now = new Date()
		const today = [now.getFullYear(), now.getMonth() + 1, now.getDate()]
			.map((part) => String(part).padStart(2, "0"))
			.join("-")
		const groupsByKey = {}
		const ordered = []
		for (const row of filteredRows.value) {
			const overdue = row.kind === "order" && row.date < today
			const key = overdue ? "overdue" : row.date
			if (!groupsByKey[key]) {
				groupsByKey[key] = { key, overdue, label: overdue ? "Überfällig" : relativeDate(row.date, today), rows: [] }
				ordered.push(groupsByKey[key])
			}
			groupsByKey[key].rows.push(row)
		}
		return ordered.sort((a, b) => (a.overdue ? -1 : b.overdue ? 1 : a.key.localeCompare(b.key)))
	})

	function relativeDate(date, today) {
		const dayMs = 24 * 60 * 60 * 1000
		const diffDays = Math.round((new Date(date) - new Date(today)) / dayMs)
		if (diffDays === 0) return "Heute"
		if (diffDays === 1) return "Morgen"
		if (diffDays === -1) return "Gestern"
		return new Date(date).toLocaleDateString("de-DE", {
			weekday: "short",
			day: "2-digit",
			month: "2-digit",
			year: "numeric",
		})
	}

	function groupTitle(group) {
		return `${group.label} · ${group.rows.length}`
	}

	function groupColor(group) {
		return group.overdue ? "var(--ink-red-5)" : "var(--ink-gray-6)"
	}

	function statusLabel(row) {
		if (row.kind === "note" && row.status === "blocked") {
			return row.missing_count === 1 ? "1 Artikel fehlt" : `${row.missing_count} Artikel fehlen`
		}
		return STATUS_LABELS[row.status]
	}

	function statusTheme(row) {
		return STATUS_THEMES[row.status]
	}

	// The date sits in the group heading, so the row names the customer, the draft note and
	// who is picking it (in progress) or who picked it (ready).
	function metaLine(row) {
		const parts = [row.customer_name]
		if (row.draft_note) parts.push(`LS ${row.draft_note}`)
		if (row.status === "ready" && row.picked_by_names?.length) {
			parts.push(`gepickt von ${row.picked_by_names.join(", ")}`)
		} else if (row.picking_user_name) {
			parts.push(row.picking_user_name)
		}
		return parts.join(" · ")
	}

	// Orders without a Delivery Note have nothing picked yet.
	function hasPickProgress(row) {
		return row.kind === "note" || Boolean(row.draft_note)
	}

	function countLabel(row) {
		return hasPickProgress(row) ? `${row.picked_count}/${row.line_count}` : "–"
	}


	function pickedPercent(row) {
		return Math.round((row.picked_count / row.line_count) * 100)
	}

	function openNote(name) {
		router.push({ name: "Lieferschein", params: { name } })
	}

	async function openRow(row) {
		if (opening.value) return
		if (row.kind === "note") return openNote(row.name)
		if (row.draft_note) return openNote(row.draft_note)
		if (!isSelectable(row)) {
			toast.error("Dieser Auftrag ist nicht vollständig lieferbar.")
			return
		}
		opening.value = row.name
		try {
			const name = await call("picking.actions.create_note_from_order", {
				sales_order: row.name,
				warehouse: warehouse.value,
			})
			openNote(name)
		} catch (error) {
			toast.error(error.messages?.join(" ") || error.message)
		} finally {
			opening.value = ""
		}
	}

	function openSettings() {
		router.push({ name: "Einstellungen" })
	}

	return {
		warehouse,
		warehouseOptions,
		filter,
		tabOptions,
		filteredRows,
		loading,
		opening,
		orderMode,
		pageTitle,
		firstHeader,
		emptyTitle,
		loadRows,
		statusLabel,
		statusTheme,
		metaLine,
		countLabel,
		hasPickProgress,
		groups,
		groupTitle,
		groupColor,
		pickedPercent,
		openRow,
		openSettings,
	}
}