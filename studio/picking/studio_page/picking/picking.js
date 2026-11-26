import { ref, computed, watch } from "vue"
import { call, toast } from "frappe-ui"
import { loadSettings, fetchReservedQty } from "@app/lib/picking.js"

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

// Free stock of a warehouse. Stock that hard reservations hold for Sales Orders is not free,
// except for the orders passed to freeQty (their own reservation counts for them).
async function fetchStock(warehouseName) {
	const bins = await call("frappe.client.get_list", {
		doctype: "Bin",
		fields: ["item_code", "actual_qty", "reserved_stock"],
		filters: [["warehouse", "=", warehouseName]],
		limit_page_length: 0,
	})
	const unreservedByItem = {}
	for (const bin of bins) {
		unreservedByItem[bin.item_code] = bin.actual_qty - bin.reserved_stock
	}
	const reservedByOrderItem = await fetchReservedQty(warehouseName)

	function freeQty(itemCode, salesOrders) {
		let qty = unreservedByItem[itemCode] || 0
		for (const salesOrder of salesOrders) qty += reservedByOrderItem[`${salesOrder}|${itemCode}`] || 0
		return qty
	}
	return freeQty
}

// Draft Delivery Notes with lines from this warehouse, each marked deliverable
// when the free stock covers every item on the note.
async function fetchNotes(warehouseName, freeQty) {
	const lines = await call("frappe.client.get_list", {
		doctype: "Delivery Note",
		fields: [
			"name",
			"customer_name",
			"posting_date",
			"items.item_code",
			"items.stock_qty",
			"items.has_item_scanned",
			"items.against_sales_order",
		],
		filters: [
			["Delivery Note", "docstatus", "=", 0],
			["Delivery Note Item", "warehouse", "=", warehouseName],
		],
		order_by: "posting_date asc, name asc",
		limit_page_length: 0,
	})

	const notesByName = {}
	for (const line of lines) {
		if (!notesByName[line.name]) {
			notesByName[line.name] = {
				name: line.name,
				customer_name: line.customer_name,
				date: line.posting_date,
				neededByItem: {},
				salesOrdersByItem: {},
				lineCount: 0,
				pickedCount: 0,
			}
		}
		const note = notesByName[line.name]
		note.lineCount += 1
		if (line.has_item_scanned) note.pickedCount += 1
		note.neededByItem[line.item_code] = (note.neededByItem[line.item_code] || 0) + line.stock_qty
		if (!note.salesOrdersByItem[line.item_code]) note.salesOrdersByItem[line.item_code] = new Set()
		if (line.against_sales_order) note.salesOrdersByItem[line.item_code].add(line.against_sales_order)
	}

	return Object.values(notesByName).map((note) => {
		const missingItems = Object.keys(note.neededByItem).filter(
			(code) => freeQty(code, note.salesOrdersByItem[code]) < note.neededByItem[code],
		)
		let status = missingItems.length ? "blocked" : "deliverable"
		if (note.pickedCount === note.lineCount) status = "ready"
		return {
			kind: "note",
			name: note.name,
			customer_name: note.customer_name,
			date: note.date,
			lineCount: note.lineCount,
			pickedCount: note.pickedCount,
			missingCount: missingItems.length,
			status,
		}
	})
}

// Submitted Sales Orders with undelivered lines from this warehouse.
// An order with a draft Delivery Note is "in_progress", or "ready" once all its lines are picked.
async function fetchOrders(warehouseName, freeQty) {
	const lines = await call("frappe.client.get_list", {
		doctype: "Sales Order",
		fields: [
			"name",
			"customer_name",
			"delivery_date",
			"items.item_code",
			"items.stock_qty",
			"items.delivered_qty",
			"items.conversion_factor",
		],
		filters: [
			["Sales Order", "docstatus", "=", 1],
			["Sales Order", "status", "not in", ["Closed", "On Hold", "Completed"]],
			["Sales Order", "per_delivered", "<", 100],
			["Sales Order Item", "warehouse", "=", warehouseName],
		],
		order_by: "delivery_date asc, name asc",
		limit_page_length: 0,
	})

	const ordersByName = {}
	for (const line of lines) {
		const pendingQty = line.stock_qty - line.delivered_qty * line.conversion_factor
		if (pendingQty <= 0) continue
		if (!ordersByName[line.name]) {
			ordersByName[line.name] = {
				name: line.name,
				customer_name: line.customer_name,
				date: line.delivery_date,
				neededByItem: {},
				lineCount: 0,
			}
		}
		const order = ordersByName[line.name]
		order.lineCount += 1
		order.neededByItem[line.item_code] = (order.neededByItem[line.item_code] || 0) + pendingQty
	}

	const orderNames = Object.keys(ordersByName)
	// One row per draft Delivery Note Item that belongs to one of these orders.
	const draftByOrder = {}
	if (orderNames.length) {
		const draftLines = await call("frappe.client.get_list", {
			doctype: "Delivery Note",
			fields: ["name", "items.against_sales_order", "items.has_item_scanned"],
			filters: [
				["Delivery Note", "docstatus", "=", 0],
				["Delivery Note Item", "against_sales_order", "in", orderNames],
			],
			limit_page_length: 0,
		})
		for (const draftLine of draftLines) {
			const salesOrder = draftLine.against_sales_order
			if (!draftByOrder[salesOrder]) draftByOrder[salesOrder] = { name: draftLine.name, lineCount: 0, pickedCount: 0 }
			draftByOrder[salesOrder].lineCount += 1
			if (draftLine.has_item_scanned) draftByOrder[salesOrder].pickedCount += 1
		}
	}

	return Object.values(ordersByName).map((order) => {
		const itemCodes = Object.keys(order.neededByItem)
		const freeByItem = {}
		for (const code of itemCodes) freeByItem[code] = freeQty(code, [order.name])
		const missingItems = itemCodes.filter((code) => freeByItem[code] < order.neededByItem[code])
		const anyAvailable = itemCodes.some((code) => freeByItem[code] > 0)

		const draft = draftByOrder[order.name]

		let status = "deliverable"
		if (draft) status = draft.pickedCount === draft.lineCount ? "ready" : "in_progress"
		else if (missingItems.length && anyAvailable) status = "partial"
		else if (missingItems.length) status = "blocked"

		return {
			kind: "order",
			name: order.name,
			customer_name: order.customer_name,
			date: order.date,
			lineCount: draft ? draft.lineCount : order.lineCount,
			pickedCount: draft ? draft.pickedCount : 0,
			missingCount: missingItems.length,
			status,
			draftNote: draft?.name,
			freeByItem,
		}
	})
}

// Builds a draft Delivery Note from the order with ERPNext's mapper. Only lines from the
// picking warehouse are kept. For a partial delivery, quantities are cut to the free stock.
async function createNoteFromOrder(order, warehouseName, cutToFreeStock) {
	const note = await call("erpnext.selling.doctype.sales_order.mapper.make_delivery_note", {
		source_name: order.name,
	})
	const remainingByItem = { ...order.freeByItem }
	const items = []
	for (const row of note.items) {
		if (row.warehouse !== warehouseName) continue
		if (cutToFreeStock) {
			const stockQty = Math.min(row.stock_qty, Math.max(remainingByItem[row.item_code] || 0, 0))
			if (stockQty <= 0) continue
			remainingByItem[row.item_code] -= stockQty
			row.stock_qty = stockQty
			row.qty = stockQty / row.conversion_factor
		}
		row.idx = items.length + 1
		items.push(row)
	}
	note.items = items
	return call("frappe.client.insert", { doc: note })
}

const STATUS_LABELS = {
	deliverable: "Lieferbar",
	partial: "Teilweise lieferbar",
	blocked: "Nicht lieferbar",
	in_progress: "In Arbeit",
	ready: "Versandbereit",
}
const STATUS_THEMES = { deliverable: "green", partial: "amber", blocked: "red", in_progress: "blue", ready: "green" }

// Data source of this page: warehouses (Document List of non-group, enabled warehouses).
export default function setup({ router, warehouses }) {
	const warehouse = ref(readSavedWarehouse())
	const filter = ref("all")
	const rows = ref([])
	const loading = ref(false)
	const opening = ref("")
	const settings = ref(null)
	const settingsLoaded = loadSettings().then((doc) => (settings.value = doc))

	// Preselect the first warehouse when none was remembered.
	watch(
		() => warehouses.data,
		(data) => {
			if (!warehouse.value && data?.length) warehouse.value = data[0].name
		},
		{ immediate: true },
	)

	const warehouseOptions = computed(() => (warehouses.data || []).map((row) => row.name))
	const orderMode = computed(() => settings.value?.start_from === "Aufträge")
	const allowPartial = computed(() => settings.value?.partial_delivery === "Verfügbare Menge liefern")
	const pageTitle = computed(() => (orderMode.value ? "Picking · Aufträge" : "Picking · Lieferscheine"))
	const firstHeader = computed(() => (orderMode.value ? "Auftrag" : "Lieferschein"))
	const emptyTitle = computed(() => (orderMode.value ? "Keine Aufträge" : "Keine Lieferscheine"))

	async function loadRows() {
		if (!warehouse.value) {
			rows.value = []
			return
		}
		loading.value = true
		try {
			await settingsLoaded
			const freeQty = await fetchStock(warehouse.value)
			rows.value = orderMode.value
				? await fetchOrders(warehouse.value, freeQty)
				: await fetchNotes(warehouse.value, freeQty)
		} finally {
			loading.value = false
		}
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
		return row.kind === "note" ? row.status === "deliverable" : isSelectable(row)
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
			return row.missingCount === 1 ? "1 Artikel fehlt" : `${row.missingCount} Artikel fehlen`
		}
		return STATUS_LABELS[row.status]
	}

	function statusTheme(row) {
		return STATUS_THEMES[row.status]
	}

	// The date sits in the group heading, so the row only names the customer (and draft note).
	function metaLine(row) {
		return row.draftNote ? `${row.customer_name} · LS ${row.draftNote}` : row.customer_name
	}

	// Orders without a Delivery Note have nothing picked yet.
	function hasPickProgress(row) {
		return row.kind === "note" || Boolean(row.draftNote)
	}

	function countLabel(row) {
		return hasPickProgress(row) ? `${row.pickedCount}/${row.lineCount}` : "–"
	}


	function pickedPercent(row) {
		return Math.round((row.pickedCount / row.lineCount) * 100)
	}

	function openNote(name) {
		router.push({ name: "Lieferschein", params: { name } })
	}

	async function openRow(row) {
		if (opening.value) return
		if (row.kind === "note") return openNote(row.name)
		if (row.draftNote) return openNote(row.draftNote)
		if (!isSelectable(row)) {
			toast.error("Dieser Auftrag ist nicht vollständig lieferbar.")
			return
		}
		opening.value = row.name
		try {
			const note = await createNoteFromOrder(row, warehouse.value, row.status === "partial")
			openNote(note.name)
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