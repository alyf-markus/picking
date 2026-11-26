import { call } from "frappe-ui"

// Loads a Delivery Note and enriches its item rows (see enrichRows).
// frappe.client.get is used because it keeps the child row names.
export async function loadNote(name) {
	const note = await call("frappe.client.get", { doctype: "Delivery Note", name })
	note.items = await enrichRows(note.items)
	return note
}

// Copies of Delivery Note Item rows with has_serial_no and has_batch_no from the Item,
// the item's first barcode as ean, and batch_id (the readable batch number).
export async function enrichRows(rows) {
	const itemCodes = [...new Set(rows.map((row) => row.item_code))]
	const batchNames = rows.map((row) => row.batch_no).filter(Boolean)

	// One row per barcode, or one row with barcode null for items without one.
	const items = await call("frappe.client.get_list", {
		doctype: "Item",
		fields: ["name", "has_serial_no", "has_batch_no", "barcodes.barcode"],
		filters: [["name", "in", itemCodes]],
		limit_page_length: 0,
	})
	const batches = batchNames.length
		? await call("frappe.client.get_list", {
				doctype: "Batch",
				fields: ["name", "batch_id"],
				filters: [["name", "in", batchNames]],
				limit_page_length: 0,
			})
		: []

	const itemByCode = {}
	for (const item of items) {
		if (!itemByCode[item.name] || (!itemByCode[item.name].barcode && item.barcode)) itemByCode[item.name] = item
	}
	const batchIdByName = {}
	for (const batch of batches) batchIdByName[batch.name] = batch.batch_id

	return rows.map((row) => ({
		...row,
		has_serial_no: itemByCode[row.item_code].has_serial_no,
		has_batch_no: itemByCode[row.item_code].has_batch_no,
		batch_id: row.batch_no ? batchIdByName[row.batch_no] : "",
		ean: itemByCode[row.item_code].barcode || "",
	}))
}

export function splitSerials(text) {
	return (text || "")
		.split("\n")
		.map((serial) => serial.trim())
		.filter(Boolean)
}

export function formatQty(row) {
	return `${row.qty} ${row.uom}`
}

// "PICK-001 · EAN 4006381333931", or just the item code without a barcode.
export function itemIdentity(row) {
	return row.ean ? `${row.item_code} · EAN ${row.ean}` : row.item_code
}

// Removes one item row from a draft Delivery Note (nothing of it could be picked).
export async function removeNoteRow(noteName, rowName) {
	const note = await call("frappe.client.get", { doctype: "Delivery Note", name: noteName })
	note.items = note.items.filter((row) => row.name !== rowName)
	await call("frappe.client.save", { doc: note })
}

export async function loadSettings() {
	return call("frappe.client.get", { doctype: "Picking Settings", name: "Picking Settings" })
}

const OPEN_RESERVATION_FILTERS = [
	["voucher_type", "=", "Sales Order"],
	["docstatus", "=", 1],
	["status", "not in", ["Delivered", "Cancelled", "Closed"]],
]

// Open hard reservations in a warehouse as { "<sales order>|<item code>": qty still reserved }.
export async function fetchReservedQty(warehouse) {
	const rows = await call("frappe.client.get_list", {
		doctype: "Stock Reservation Entry",
		fields: ["voucher_no", "item_code", "reserved_qty", "delivered_qty"],
		filters: [["warehouse", "=", warehouse], ...OPEN_RESERVATION_FILTERS],
		limit_page_length: 0,
	})
	const qtyByOrderItem = {}
	for (const row of rows) {
		const key = `${row.voucher_no}|${row.item_code}`
		qtyByOrderItem[key] = (qtyByOrderItem[key] || 0) + row.reserved_qty - row.delivered_qty
	}
	return qtyByOrderItem
}

// Serial numbers and batches that open reservations hold for one item in a warehouse.
// serial_no and batch_no are document names (Serial No / Batch), not the readable numbers.
export async function fetchReservedEntries(warehouse, itemCode) {
	const rows = await call("frappe.client.get_list", {
		doctype: "Stock Reservation Entry",
		fields: [
			"name",
			"voucher_no",
			"sb_entries.serial_no",
			"sb_entries.batch_no",
			"sb_entries.qty",
			"sb_entries.delivered_qty",
		],
		filters: [["warehouse", "=", warehouse], ["item_code", "=", itemCode], ...OPEN_RESERVATION_FILTERS],
		limit_page_length: 0,
	})
	return rows
		.filter((row) => row.qty > row.delivered_qty)
		.map((row) => ({
			reservation: row.name,
			salesOrder: row.voucher_no,
			serialName: row.serial_no,
			batchName: row.batch_no,
			qty: row.qty - row.delivered_qty,
		}))
}

// Puts newSerialName in place of oldSerialName in a submitted Stock Reservation Entry.
// ERPNext does not allow editing the serial of an existing row, so the row is replaced.
export async function replaceReservedSerial(reservation, oldSerialName, newSerialName) {
	const doc = await call("frappe.client.get", { doctype: "Stock Reservation Entry", name: reservation })
	doc.sb_entries = doc.sb_entries.map((entry) =>
		entry.serial_no === oldSerialName
			? { doctype: "Serial and Batch Entry", serial_no: newSerialName, qty: entry.qty, warehouse: entry.warehouse }
			: entry,
	)
	await call("frappe.client.save", { doc })
}